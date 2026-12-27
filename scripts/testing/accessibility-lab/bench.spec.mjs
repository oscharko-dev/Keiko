// Accessibility lab (#4958): the Keiko measurement. It seeds the fixture data, discovers every
// reachable surface in English and German, checks the coverage minimum against the axe smoke
// contract and measures each surface under the run plan. The raw result goes to the run folder for
// run.mjs; a missed contract surface fails this test, which makes the run exit 2.
import { expect, test } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runPlanOver } from "./bench-run.mjs";
import { LANGUAGES, runPlan } from "./conditions.mjs";
import { checkCoverage, discover, matchLanguages } from "./discover.mjs";
import { privatePaths, readLabEnv } from "./lab-env.mjs";
import { fixtureIntact, seedFixtures } from "./lab-fixtures.mjs";
import { safeText } from "./findings.mjs";
import { Recorder } from "./recorder.mjs";
import { blockedRequests, openSurface } from "./surface.mjs";

const lab = readLabEnv(process.env);

/** The surfaces of one language, each with an opener that replays that language's own path. */
function targetsOf(browser, surfaces) {
  const byLang = new Map();
  for (const lang of LANGUAGES) {
    const targets = surfaces
      .filter((surface) => surface.byLanguage[lang] !== undefined)
      .map((surface) => {
        const own = { ...surface.byLanguage[lang], key: surface.key };
        return { surface: own, open: (options) => openSurface(browser, lab, own, options) };
      });
    byLang.set(lang, targets);
  }
  return (lang) => byLang.get(lang) ?? [];
}

/** The raw file holds names the page showed: every one passes the same redaction as the report. */
function redacted(raw, paths) {
  const text = (value) => safeText(value, paths);
  return {
    ...raw,
    surfaces: raw.surfaces.map((surface) => ({
      ...surface,
      name: text(surface.name),
      path: surface.path.map((step) => ({ ...step, name: text(step.name) })),
    })),
    skipped: raw.skipped.map((entry) => ({
      ...entry,
      control: text(entry.control),
      reason: text(entry.reason),
    })),
    errors: raw.errors.map((entry) => ({ ...entry, message: text(entry.message) })),
    blocked: {
      ...raw.blocked,
      destructive: raw.blocked.destructive.map((entry) => ({ ...entry, path: text(entry.path) })),
    },
  };
}

function writeRaw(raw) {
  mkdirSync(join(lab.outDir, "raw"), { recursive: true });
  writeFileSync(join(lab.outDir, "raw", "keiko.json"), `${JSON.stringify(raw, null, 2)}\n`);
}

test("Keiko: every reachable surface measured", async ({ browser }) => {
  const errors = [];
  await seedFixtures(browser, lab);
  const byLanguage = {};
  for (const lang of LANGUAGES) {
    byLanguage[lang] = await discover(browser, lab, lang);
    errors.push(...byLanguage[lang].errors.map((entry) => ({ ...entry, lang })));
  }
  const { surfaces, oneLanguage } = matchLanguages(byLanguage);
  const coverage = checkCoverage(surfaces);
  const skipped = LANGUAGES.flatMap((lang) =>
    byLanguage[lang].skipped.map((entry) => ({ ...entry, lang })),
  );
  const publicSurfaces = surfaces.map(({ byLanguage: _paths, ...surface }) => surface);
  const recorder = new Recorder(lab.outDir, privatePaths(lab));
  if (coverage.missing.length === 0) {
    await runPlanOver(runPlan(lab.mode), targetsOf(browser, surfaces), recorder, errors);
  }
  if (!fixtureIntact(lab.fixtureDir)) {
    errors.push({
      surface: "fixtures",
      measurement: "guard",
      message:
        "the fixture changed during the run: the file the delete confirmation was opened on is gone, or its uncommitted change was discarded",
    });
  }
  const raw = {
    surfaces: publicSurfaces,
    coverage,
    oneLanguage,
    skipped,
    observations: recorder.observations,
    errors,
    blocked: blockedRequests(),
  };
  writeRaw(redacted(raw, privatePaths(lab)));
  expect(coverage.missing, "contract surfaces discovery did not reach").toEqual([]);
});
