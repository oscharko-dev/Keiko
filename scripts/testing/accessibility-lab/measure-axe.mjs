// Accessibility lab (#4958): axe-core over the surface through the shared runner of the axe smoke
// (`runAxe`, imported unchanged). The runner returns rule ids without their tags, so the bench reads
// each rule's WCAG tags from the axe bundle it injected and maps them to the success criterion.
/* global document, window */
import { runAxe } from "../../../tests/e2e/support/axe.ts";
import { criterionFromAxeTag } from "./criteria.mjs";
import { ROOT_SELECTOR } from "./surface.mjs";

/** The success criterion of an axe rule from its tags; the first criterion tag wins. */
export function criterionOfRule(tags) {
  for (const tag of tags) {
    const criterion = criterionFromAxeTag(tag);
    if (criterion !== undefined) return criterion;
  }
  return undefined;
}

async function ruleTags(page) {
  return page.evaluate(() =>
    Object.fromEntries(window.axe.getRules().map((rule) => [rule.ruleId, rule.tags])),
  );
}

/**
 * Under forced colours the browser replaces Keiko's palette with system colours, so a contrast
 * result there measures the system palette, not Keiko's tokens: it is a review item.
 */
export async function measureAxe(ctx) {
  const violations = await runAxe(ctx.page, ROOT_SELECTOR);
  if (violations.length === 0) return;
  const tags = await ruleTags(ctx.page);
  for (const violation of violations) {
    const criterion = criterionOfRule(tags[violation.id] ?? []);
    if (criterion === undefined) continue;
    const forcedContrast =
      ctx.condition.contrast === "forced-colors" && violation.id.includes("contrast");
    for (const node of violation.nodes) {
      const element = await ctx.page
        .evaluate((target) => {
          const found = document.querySelector(target.at(-1));
          return found === null ? null : window.__a11yLab.describe(found);
        }, node.target)
        .catch(() => null);
      if (element === null) continue;
      await ctx.record({
        measurement: "axe",
        criterion,
        rule: violation.id,
        impact: violation.impact,
        outcome: forcedContrast ? "review" : "finding",
        element,
        detail: `${violation.help} (axe ${violation.id}, ${violation.impact ?? "no impact"})`,
      });
    }
  }
}
