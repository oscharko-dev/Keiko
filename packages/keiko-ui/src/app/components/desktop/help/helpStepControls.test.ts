import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OPTIONAL_WIDGET_EN_MESSAGES } from "@/lib/i18n-messages.optional.en";
import { EN_CODING_WORKBENCH_MESSAGES } from "../widgets/coding-workbench/coding-workbench-i18n.en";
import { helpContent } from "./helpContent";
import {
  HELP_NAMED_CONTROLS,
  HELP_POINTING_TOPICS,
  HELP_UNANCHORED_CONTROLS,
  helpStepTargets,
  type HelpStepTarget,
} from "./helpStepControls";
import { HELP_TOPICS } from "./helpTopics";

const NAMED: Readonly<Record<string, readonly string[]>> = HELP_NAMED_CONTROLS;
const UNANCHORED: Readonly<Record<string, string>> = HELP_UNANCHORED_CONTROLS;
// This file sits in `desktop/help`; the path must not depend on where the tests were started.
const DESKTOP = join(import.meta.dirname, "..");

/** Every product source below the desktop components, without tests. */
function productSources(directory: string = DESKTOP): readonly string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return productSources(path);
    return /\.tsx?$/u.test(entry.name) && !/\.test\.tsx?$/u.test(entry.name) ? [path] : [];
  });
}

/** How often each target is attached to a control in the product: `helpTarget("<id>")`. */
function attachedTargets(): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const path of productSources())
    for (const [, target] of readFileSync(path, "utf8").matchAll(/helpTarget\("([^"]+)"\)/gu))
      if (target !== undefined) counts.set(target, (counts.get(target) ?? 0) + 1);
  return counts;
}

/** Every target the steps of the pointing guides can point at, with the step that names it. */
function pointedTargets(): readonly (readonly [target: string, step: string])[] {
  return HELP_POINTING_TOPICS.flatMap((topic) =>
    helpContent(topic).steps.flatMap((_step, index) =>
      helpStepTargets(topic, index + 1).map(
        ({ target }) => [target, `${topic} step ${String(index + 1)}`] as const,
      ),
    ),
  );
}

describe("help step targets (#4710)", () => {
  it("points at the controls a step names, each where it lives", () => {
    expect(helpStepTargets("chat", 1)).toEqual<HelpStepTarget[]>([
      { target: "chat.model.change", home: "chat" },
      { target: "rail.settings", home: "shell" },
      { target: "settings.tabs.models", home: "settings" },
    ]);
    // The other window's control keeps its home: Files names the chat's source switch.
    expect(helpStepTargets("files", 5)).toEqual<HelpStepTarget[]>([
      { target: "chat.grounding.label", home: "chat" },
    ]);
    expect(helpStepTargets("coding", 6)).toEqual<HelpStepTarget[]>([
      { target: "codingWorkbench.changes.title", home: "coding" },
      { target: "rail.codingHistory", home: "shell" },
    ]);
  });

  it("points at the control that opens a menu when a step names the menu's entries", () => {
    // Both entries are in one menu: the step points at its opener once.
    expect(helpStepTargets("chat", 2)).toEqual<HelpStepTarget[]>([
      { target: "chat.grounding.label", home: "chat" },
    ]);
    // The opener is named itself and by its three entries: still one target.
    expect(helpStepTargets("coding", 3)).toEqual<HelpStepTarget[]>([
      { target: "codingWorkbench.composer.authority.label", home: "coding" },
    ]);
    // An opener is a real control with its own label.
    expect(OPTIONAL_WIDGET_EN_MESSAGES["chat.grounding.label"]).toEqual(expect.any(String));
    expect(EN_CODING_WORKBENCH_MESSAGES["codingWorkbench.composer.authority.label"]).toEqual(
      expect.any(String),
    );
  });

  it("leaves out a control that has nothing to point at, and says why", () => {
    expect(UNANCHORED["filesWidget.menu.duplicate"]).toBe("contextMenuEntry");
    expect(helpStepTargets("files", 4).map(({ target }) => target)).toEqual([
      "filesWidget.newFile",
      "filesWidget.newFolder",
      "filesWidget.refresh",
    ]);
  });

  it("points at nothing for a step that names no control or a step that does not exist", () => {
    expect(NAMED["files.step2.body"]).toBeUndefined();
    expect(helpStepTargets("files", 2)).toEqual([]);
    expect(helpStepTargets("chat", 0)).toEqual([]);
    expect(helpStepTargets("chat", 7)).toEqual([]);
  });

  it.each(HELP_TOPICS.filter((topic) => !HELP_POINTING_TOPICS.some((other) => other === topic)))(
    "does not point for the %s guide, whose controls carry no target yet",
    (topic) => {
      for (const [index] of helpContent(topic).steps.entries())
        expect(helpStepTargets(topic, index + 1)).toEqual([]);
    },
  );

  it.each(HELP_POINTING_TOPICS)(
    "accounts for every control the steps of the %s guide name: a target or a reason",
    (topic) => {
      for (const [index] of helpContent(topic).steps.entries()) {
        const named = NAMED[`${topic}.step${String(index + 1)}.body`] ?? [];
        const unanchored = named.filter((control) => Object.hasOwn(UNANCHORED, control));
        const targets = helpStepTargets(topic, index + 1);
        // A step that names a control points at something unless every control has a reason.
        if (named.length > unanchored.length) expect(targets.length).toBeGreaterThan(0);
        expect(targets.length).toBeLessThanOrEqual(named.length - unanchored.length);
      }
    },
  );

  // The proof that the product still carries every target: removing a `helpTarget(...)` from a
  // control, or renaming it, fails here before a guide points at nothing.
  it.each(pointedTargets())("the control %s (%s) carries its target in the product", (target) => {
    expect(attachedTargets().get(target) ?? 0).toBeGreaterThan(0);
  });

  it("attaches no target that no pointing guide step names", () => {
    const pointed = new Set(pointedTargets().map(([target]) => target));
    expect([...attachedTargets().keys()].filter((target) => !pointed.has(target))).toEqual([]);
  });
});
