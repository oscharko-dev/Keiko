// Which browser engines this run of the reference tests may launch. Unset means both, so
// `node design-system/run-tests.js` checks both engines and includes nested files.
import process from "node:process";
import { test } from "node:test";
import { chromium, webkit } from "@playwright/test";
import { ENGINE_VARIABLE, selectEngines } from "./run-tests.js";

const selected = selectEngines(process.env[ENGINE_VARIABLE]);

/** `test` for a file or case that launches Chromium; skipped when this run has no Chromium. */
export const chromiumTest = selected.includes("chromium") ? test : test.skip;
/** `test` for a case that launches WebKit; skipped when this run has no WebKit. */
export const webkitTest = selected.includes("webkit") ? test : test.skip;
/** The selected engines, for tests that repeat one check in each. */
export const engines = [chromium, webkit].filter((engine) => selected.includes(engine.name()));
