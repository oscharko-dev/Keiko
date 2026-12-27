// Accessibility lab (#4958): collects observations and takes one screenshot per finding, at its first
// place, with the element outlined. Screenshots show only the hermetic run's fixture data and stay
// in the lab's ignored output folder; the result file carries their digests.
/* global document, window */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { findingKey, safeText } from "./findings.mjs";

const MAX_DETAIL_CHARS = 240;

const OUTLINE_ID = "a11y-lab-outline";

/** The language-neutral part of an element description that the finding key is built from. */
function signatureOfElement(element) {
  return {
    role: element.role ?? "",
    tag: element.tag ?? "",
    classes: element.classes ?? [],
    parentClasses: element.parentClasses ?? [],
    anchor: element.anchor ?? "",
  };
}

async function outlinedScreenshot(page, rect) {
  await page.evaluate(
    ({ box, id }) => {
      const outline = document.createElement("div");
      outline.id = id;
      const left = Math.max(0, Math.min(box.x, window.innerWidth - 4));
      const top = Math.max(0, Math.min(box.y, window.innerHeight - 4));
      Object.assign(outline.style, {
        position: "fixed",
        left: `${String(left - 3)}px`,
        top: `${String(top - 3)}px`,
        width: `${String(Math.max(box.width, 4) + 6)}px`,
        height: `${String(Math.max(box.height, 4) + 6)}px`,
        outline: "3px solid #ff00ff",
        // Forced colours would turn the marker into a system colour; it stays magenta.
        forcedColorAdjust: "none",
        zIndex: "2147483647",
        pointerEvents: "none",
      });
      document.body.append(outline);
    },
    { box: rect, id: OUTLINE_ID },
  );
  try {
    return await page.screenshot({ animations: "disabled", caret: "hide", scale: "css" });
  } finally {
    await page.evaluate((id) => document.getElementById(id)?.remove(), OUTLINE_ID);
  }
}

export class Recorder {
  /**
   * @param {string} outDir the run's output folder
   * @param {readonly string[]} privatePaths paths that must never reach a report
   */
  constructor(outDir, privatePaths) {
    this.outDir = outDir;
    this.privatePaths = privatePaths;
    this.observations = [];
    this.shots = new Map();
  }

  /** Records one observation of `surface` under `condition`; the first place of a finding gets a screenshot. */
  async record(page, surface, condition, observation) {
    const entry = {
      measurement: observation.measurement,
      criterion: observation.criterion,
      rule: observation.rule,
      impact: observation.impact,
      outcome: observation.outcome,
      signature: signatureOfElement(observation.element),
      label: safeText(observation.element.label ?? "", this.privatePaths),
      detail: safeText(observation.detail ?? "", this.privatePaths, MAX_DETAIL_CHARS),
      surface,
      condition,
    };
    const key = findingKey(entry);
    if (
      entry.outcome === "finding" &&
      !this.shots.has(key) &&
      page !== undefined &&
      observation.element.rect !== undefined
    ) {
      const shot = await this.screenshot(page, key, observation.element.rect);
      // A failed screenshot is named on the observation and tried again at the next place.
      if (shot.error === undefined) this.shots.set(key, shot);
      else entry.screenshotError = safeText(shot.error, this.privatePaths);
    }
    if (this.shots.has(key)) entry.screenshot = this.shots.get(key);
    this.observations.push(entry);
  }

  async screenshot(page, key, rect) {
    let image;
    try {
      image = await outlinedScreenshot(page, rect);
    } catch (error) {
      return { error: error instanceof Error ? error.message.split("\n")[0] : String(error) };
    }
    const dir = join(this.outDir, "screenshots");
    mkdirSync(dir, { recursive: true });
    const file = `${key}.png`;
    writeFileSync(join(dir, file), image);
    return {
      file: `screenshots/${file}`,
      sha256: createHash("sha256").update(image).digest("hex"),
    };
  }
}
