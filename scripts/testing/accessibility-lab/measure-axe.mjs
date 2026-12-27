// Accessibility lab (#4958): one axe-core scan of the document in each replayed page state.
// Document rules share a report location. Element rules are attributed to the measured surface.
/* global document, window */
import { runDocumentAxe } from "../../../tests/e2e/support/axe.ts";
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

/** Locates the outer target, following a selector chain through any shadow roots. */
async function locateNode(page, target) {
  return page.evaluate(
    ({ parts, rootSelector }) => {
      const root = document.querySelector(rootSelector);
      if (root === null) throw new Error("Axe surface is missing");
      let scope = document;
      let found;
      let inside = false;
      for (const selector of [parts[0]].flat()) {
        found = scope?.querySelector(selector);
        if (!found) return null;
        inside ||= root.contains(found);
        scope = found.shadowRoot;
      }
      if (found.matches("html, head, head *, body") && parts.length === 1) {
        const { role, tag, anchor, label } = window.__a11yLab.describe(found);
        return { place: "document", element: { role, tag, anchor, label } };
      }
      if (!inside) return { place: "outside" };
      // A longer target points into a frame. Keep the node, with a signature from its selectors.
      return {
        place: "surface",
        element: parts.length === 1 ? window.__a11yLab.describe(found) : null,
      };
    },
    { parts: target, rootSelector: ROOT_SELECTOR },
  );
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

async function recordNode(ctx, target, result, incomplete) {
  const located = await locateNode(ctx.page, target);
  if (located?.place === "outside") return;
  const element = located?.element ?? targetElement(result.rule, target);
  // Keep an incomplete sighting visible even when the same node has a violation in another state.
  if (incomplete) element.anchor += "#axe-incomplete";
  await ctx.record({ ...result, element }, located?.place);
}

async function recordRule(ctx, rule, criterion, incomplete) {
  // Forced colours replace Keiko's palette with system colours. A contrast result there needs review.
  const forcedContrast = ctx.condition.contrast === "forced-colors" && rule.id.includes("contrast");
  const status = incomplete ? "needs manual review" : (rule.impact ?? "no impact");
  const result = {
    measurement: "axe",
    criterion,
    rule: rule.id,
    impact: rule.impact,
    outcome: incomplete || forcedContrast ? "review" : "finding",
    detail: `${rule.help} (axe ${rule.id}, ${status})`,
  };
  for (const node of rule.nodes) await recordNode(ctx, node.target, result, incomplete);
}

export async function measureAxe(ctx) {
  const { violations, incomplete } = await runDocumentAxe(ctx.page);
  if (violations.length === 0 && incomplete.length === 0) return;
  const tags = await ruleTags(ctx.page);
  for (const [rules, needsReview] of [
    [violations, false],
    [incomplete, true],
  ]) {
    for (const rule of rules) {
      const criterion = criterionOfRule(tags[rule.id] ?? []);
      // A rule without a success criterion is a bench error, so the gap cannot read as a pass.
      if (criterion === undefined) throw new Error(`axe rule without a criterion tag: ${rule.id}`);
      await recordRule(ctx, rule, criterion, needsReview);
    }
  }
}
