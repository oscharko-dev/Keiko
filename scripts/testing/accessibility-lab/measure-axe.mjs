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
 * The element an axe node targets. A target entry that is a list walks shadow roots; a target of
 * more than one entry lies in a frame, which the bench does not enter: it gets an element built
 * from the rule and the target, so the violation is still recorded.
 */
async function nodeElement(page, rule, target) {
  const element = await page.evaluate((parts) => {
    if (parts.length !== 1) return null;
    const chain = Array.isArray(parts[0]) ? parts[0] : [parts[0]];
    let scope = document;
    for (const selector of chain.slice(0, -1)) {
      scope = scope?.querySelector(selector)?.shadowRoot ?? null;
    }
    const found = scope?.querySelector(chain.at(-1)) ?? null;
    return found === null ? null : window.__a11yLab.describe(found);
  }, target);
  return element ?? targetElement(rule, target);
}

/** A stand-in element for a node the bench cannot find again: its key rests on rule and target. */
export function targetElement(rule, target) {
  return {
    role: "",
    tag: "",
    classes: [],
    parentClasses: [],
    anchor: `axe-target=${rule}:${JSON.stringify(target).slice(0, 120)}`,
    label: "",
  };
}

/**
 * Under forced colours the browser replaces Keiko's palette with system colours, so a contrast
 * result there measures the system palette, not Keiko's tokens: it is a review item.
 */
export async function measureAxe(ctx) {
  const violations = await runAxe(ctx.page, ROOT_SELECTOR);
  if (violations.length === 0) return;
  const tags = await ruleTags(ctx.page);
  const unmapped = [];
  for (const violation of violations) {
    const criterion = criterionOfRule(tags[violation.id] ?? []);
    if (criterion === undefined) {
      unmapped.push(violation.id);
      continue;
    }
    const forcedContrast =
      ctx.condition.contrast === "forced-colors" && violation.id.includes("contrast");
    for (const node of violation.nodes) {
      const element = await nodeElement(ctx.page, violation.id, node.target);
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
  // A rule the bench cannot map to a success criterion is a bench error, never a silent gap.
  if (unmapped.length > 0)
    throw new Error(`axe rules without a criterion tag: ${unmapped.join(", ")}`);
}
