// #4878 Windows lab case (ADR-0043 D20/D21): on a real Windows host WITHOUT Docker or Podman, every
// governed check runs in the pinned step supervisor's AppContainer and none is skipped or refused.
// It runs only on the `windows-governed-checks` lane (KEIKO_WINDOWS_STEP_LAB=1), which hides the
// runner's Docker first; there `check-vitest-report-ran.mjs` fails the lane on any skipped test.
// Negative control: before #4878 the Coding run's package-script command was refused on such a host,
// so the command case is expected to be red on that build (not yet run against it).

import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildVerificationPlan,
  detectScripts,
  scriptTableDigest,
} from "@oscharko-dev/keiko-verification";
import { createInMemoryEvidenceStore } from "@oscharko-dev/keiko-evidence";
import { probeBackends } from "@oscharko-dev/keiko-sandbox";
import { detectWorkspace } from "@oscharko-dev/keiko-workspace";
import { createCommandRunnerManager } from "../command-runner.js";
import { createInMemoryUiStore } from "../store/index.js";
import { executeVerificationEnforced } from "./verificationExecution.js";

const LAB = process.platform === "win32" && process.env.KEIKO_WINDOWS_STEP_LAB === "1";

const PASSING = 'process.stdout.write("ok\\n");';
const FAILING = 'process.stderr.write("lint finding\\n"); process.exitCode = 1;';

describe.runIf(LAB)("governed checks on Windows without a container runtime (#4878)", () => {
  let root: string;

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-windows-lab-")));
    writeFileSync(join(root, "pass.js"), PASSING, "utf8");
    writeFileSync(join(root, "fail.js"), FAILING, "utf8");
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({
        name: "windows-lab",
        private: true,
        scripts: { typecheck: "node pass.js", test: "node pass.js", lint: "node fail.js" },
      }),
      "utf8",
    );
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("finds no container runtime on this host", () => {
    const backends = probeBackends();
    expect({ docker: backends.docker, podman: backends.podman }).toEqual({
      docker: false,
      podman: false,
    });
  });

  it("runs typecheck, tests and lint in the step backend, and a failing check fails", async () => {
    const workspace = detectWorkspace(root);
    const catalog = detectScripts(workspace);
    const plan = buildVerificationPlan(workspace, catalog, {
      only: ["typecheck", "test", "lint"],
    });
    const result = await executeVerificationEnforced({
      plan,
      workspace,
      signal: new AbortController().signal,
      correlationId: "windows-lab-verifier",
      approvedScriptsDigest: scriptTableDigest(catalog.scripts),
    });
    expect(result.probe).toMatchObject({ available: true, backend: "windows-appcontainer" });
    const statuses = Object.fromEntries(result.report.results.map((r) => [r.kind, r.status]));
    expect(statuses).toEqual({ typecheck: "passed", test: "passed", lint: "failed" });
  }, 600_000);

  it("runs a Coding run's package-script command in the step backend", async () => {
    const store = createInMemoryUiStore();
    try {
      store.createProject(root, "windows-lab");
      const manager = createCommandRunnerManager({
        store,
        evidenceStore: createInMemoryEvidenceStore(),
        isWorkspaceTrustedForPackageScripts: () => true,
      });
      const result = await manager.execute({
        projectId: root,
        taskId: "npm-script:test",
        correlationId: "windows-lab-command",
      });
      expect({ exitCode: result.exitCode, failureReason: result.failureReason }).toEqual({
        exitCode: 0,
        failureReason: "none",
      });
    } finally {
      store.close();
    }
  }, 600_000);
});
