// A Windows npm step refused before it ran is started once more inside the same command
// (ADR-0043 D21), so one step can spawn twice. Each start has its own memory watch.

import { rmSync } from "node:fs";
import { expect, it, onTestFinished, vi } from "vitest";
import type * as KeikoTools from "@oscharko-dev/keiko-tools";
import { fakeMonitor, makeWorkspace, recordingSpawn, verificationSandboxDeps } from "./_support.js";
import { runVerification } from "./orchestrator.js";
import { DEFAULT_VERIFICATION_LIMITS } from "./types.js";

vi.mock("@oscharko-dev/keiko-tools", async (importOriginal) => {
  const tools = await importOriginal<typeof KeikoTools>();
  const runCommand: typeof tools.runCommand = (input, deps) => {
    const options = {
      cwd: deps.workspace.root,
      env: {},
      shell: false,
      detached: false,
      windowsHide: true,
    } as const;
    deps.spawn("supervisor", [], options);
    if (deps.windowsStepRetry?.() !== false) deps.spawn("supervisor", [], options);
    return Promise.reject(new tools.CommandDeniedError("refused", input.command));
  };
  return { ...tools, runCommand };
});

async function watchedStarts(authorized: () => boolean): Promise<readonly string[]> {
  const workspace = makeWorkspace({ scripts: { test: "node --test" } });
  onTestFinished(() => {
    rmSync(workspace.root, { recursive: true, force: true });
  });
  const events: string[] = [];
  let watches = 0;
  const limits = DEFAULT_VERIFICATION_LIMITS;
  await runVerification(
    {
      workspaceRoot: workspace.root,
      steps: [{ kind: "test", scriptName: "test", command: "npm", args: ["test"], limits }],
    },
    {
      ...verificationSandboxDeps(),
      workspace: workspace.info,
      windowsWorkbenchNarrow: authorized,
      spawn: recordingSpawn().fn,
      networkEnforcement: "inherit",
      monitor: {
        ...fakeMonitor(),
        watch: (): (() => void) => {
          const watch = String((watches += 1));
          events.push(`watch ${watch}`);
          return (): void => {
            events.push(`stop ${watch}`);
          };
        },
      },
    },
  );
  return events;
}

it("ends the watch of a refused start before it watches the next one", async () => {
  expect(await watchedStarts(() => true)).toEqual(["watch 1", "stop 1", "watch 2", "stop 2"]);
});

it("hands the run's own authority to the second start", async () => {
  expect(await watchedStarts(() => false)).toEqual(["watch 1", "stop 1"]);
});
