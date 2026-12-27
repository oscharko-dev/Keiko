// Accessibility lab (#4958): the negative control runs before Keiko is measured. Its raw result goes
// to the run folder; a missed planted defect or a finding on the clean page fails this test, which
// skips the Keiko project (it depends on this one) and makes the run exit 2.
import { expect, test } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runPlanOver } from "./bench-run.mjs";
import { privatePaths, readLabEnv } from "./lab-env.mjs";
import {
  CONTROL_PLAN,
  controlOpener,
  controlSurfaces,
  evaluateControl,
} from "./negative-control.mjs";
import { safeText } from "./findings.mjs";
import { Recorder } from "./recorder.mjs";

const lab = readLabEnv(process.env);

test("negative control: every planted defect found, the clean page clean", async ({ browser }) => {
  const recorder = new Recorder(join(lab.outDir, "control"), privatePaths(lab));
  const errors = [];
  const targets = controlSurfaces().map((surface) => ({
    surface,
    open: controlOpener(browser, surface),
  }));
  await runPlanOver(CONTROL_PLAN, () => targets, recorder, errors);
  const verdict = evaluateControl(recorder.observations);
  const redactedErrors = errors.map((entry) => ({
    ...entry,
    message: safeText(entry.message, privatePaths(lab)),
  }));
  mkdirSync(join(lab.outDir, "raw"), { recursive: true });
  writeFileSync(
    join(lab.outDir, "raw", "negative-control.json"),
    `${JSON.stringify({ verdict, errors: redactedErrors, observations: recorder.observations }, null, 2)}\n`,
  );
  expect(errors, "the control measurements ran without errors").toEqual([]);
  expect(verdict.missed, "planted defects the bench did not find").toEqual([]);
  expect(verdict.falseFindings, "findings on the clean page").toEqual([]);
  expect(verdict.unexpectedReviews, "unexpected reviews on the clean page").toEqual([]);
});
