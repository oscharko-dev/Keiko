import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { Page } from "@playwright/test";

// GEN-TEST-E2E-004 — shared real-browser axe-core runner. The a11y estate before this was one
// governed updater's coordinator evidence (update-ui-1696; its real-BFF outage journey is CI-gated)
// plus jsdom-only component axe.
// Real-browser-only a11y failures (focus order, roving tabindex, live-region wiring, contrast in
// computed styles) can ONLY be caught here, so this lifts the update-ui runner into a reusable
// module the a11y smoke consumes. Uses the committed axe-core/axe.min.js (no network, no new dep).

const AXE_SOURCE = readFileSync(
  createRequire(import.meta.url).resolve("axe-core/axe.min.js"),
  "utf8",
);

// WCAG 2.0/2.1/2.2 A + AA, matching the update-ui evidence gate.
const WCAG_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] as const;

export interface AxeViolation {
  readonly id: string;
  readonly impact: string | null;
  readonly help: string;
  readonly nodes: readonly { readonly target: readonly string[] }[];
}

interface AxeScan {
  readonly violations: readonly AxeViolation[];
  readonly incomplete: readonly AxeViolation[];
}

// Runs axe over the element matched by `selector` and returns every violation. Callers decide which
// impact levels are gating (the smoke gate fails on serious/critical, matching the W10 criterion).
export async function runAxe(page: Page, selector: string): Promise<readonly AxeViolation[]> {
  return (await scanAxe(page, selector)).violations;
}

// The lab also needs document-wide rules and nodes that axe leaves for human review.
export async function runDocumentAxe(page: Page): Promise<AxeScan> {
  return scanAxe(page, null);
}

async function scanAxe(page: Page, selector: string | null): Promise<AxeScan> {
  // Evaluated through the DevTools protocol rather than an inline <script>, which the installed
  // artifact's Content-Security-Policy refuses (#4857). Reuse it across scans of one document.
  const alreadyInjected = await page.evaluate(() => "axe" in window);
  if (!alreadyInjected) await page.evaluate(AXE_SOURCE);
  return page.evaluate(
    async ({ rootSelector, tags }) => {
      const root = rootSelector === null ? document : document.querySelector(rootSelector);
      if (root === null) throw new Error(`Axe target not found: ${String(rootSelector)}`);
      const axeRunner = (
        window as unknown as {
          readonly axe: {
            readonly run: (
              context: Document | Element,
              options: {
                readonly runOnly: { readonly type: "tag"; readonly values: readonly string[] };
              },
            ) => Promise<AxeScan>;
          };
        }
      ).axe;
      const result = await axeRunner.run(root, { runOnly: { type: "tag", values: tags } });
      const projectRule = (rule: AxeViolation): AxeViolation => ({
        id: rule.id,
        impact: rule.impact ?? null,
        help: rule.help,
        nodes: rule.nodes.map((node) => ({ target: node.target })),
      });
      return {
        violations: result.violations.map(projectRule),
        incomplete: rootSelector === null ? result.incomplete.map(projectRule) : [],
      };
    },
    { rootSelector: selector, tags: [...WCAG_TAGS] },
  );
}

// The W10 gate criterion: zero serious/critical violations. Moderate/minor are surfaced in the
// message for triage but do not fail the smoke (they are tracked separately in the #1300 evidence).
export function seriousOrCritical(violations: readonly AxeViolation[]): readonly AxeViolation[] {
  return violations.filter((v) => v.impact === "serious" || v.impact === "critical");
}

export function formatViolations(violations: readonly AxeViolation[]): string {
  if (violations.length === 0) return "none";
  return violations
    .map(
      (v) =>
        `${v.id} (${v.impact ?? "n/a"}): ${v.help} @ ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`,
    )
    .join("\n");
}
