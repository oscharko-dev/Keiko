import { readFileSync } from "node:fs";
import { join } from "node:path";
import { render } from "@testing-library/react";
import { parse } from "postcss";
import { expect, it } from "vitest";

const styles = parse(readFileSync(join(import.meta.dirname, "pod-row.module.css"), "utf8"));

// jsdom can match the shipped selectors but does not lay out the grid.
function addAreaStyles(element: Element): Record<string, string> {
  const values: Record<string, string> = {};
  styles.walkRules((rule) => {
    if (!rule.selector.includes(".cmpDocsAdd") || !element.matches(rule.selector)) return;
    rule.walkDecls((declaration) => {
      values[declaration.prop] = declaration.value;
    });
  });
  return values;
}

it.each([
  ["a collapsed picker", <button aria-expanded="false">Add</button>, "2", "end"],
  ["a hidden field", <input type="hidden" />, "2", "end"],
  [
    "a closed disclosure",
    <details>
      <summary>Options</summary>
    </details>,
    "2",
    "end",
  ],
  ["an expanded picker", <button aria-expanded="true">Add</button>, "1 / -1", "stretch"],
  [
    "an open disclosure",
    <details open>
      <summary>Options</summary>
    </details>,
    "1 / -1",
    "stretch",
  ],
  ["a path", <input type="text" />, "1 / -1", "stretch"],
  ["a progress message", <span role="status" />, "1 / -1", "stretch"],
  ["a refusal", <span role="alert" />, "1 / -1", "stretch"],
  ["a folder confirmation", <div data-docs-wide="true" />, "1 / -1", "stretch"],
] as const)("places the document controls for %s", (_state, content, column, alignment) => {
  const { getByTestId } = render(
    <div className="cmpDocsSection">
      <div className="cmpDocsAdd" data-testid="add">
        <div className="cmpAddRow">{content}</div>
      </div>
    </div>,
  );
  expect(addAreaStyles(getByTestId("add"))).toMatchObject({
    "grid-column": column,
    "justify-items": alignment,
  });
});

it.each(["documents", "jira", "github", "sets"])(
  "rounds only the first band when %s leads",
  (first) => {
    const { container } = render(
      <div className="cmpFrame">
        {first === "documents" && (
          <div>
            <h2 className="cmpGroup">Documents</h2>
            <ul />
          </div>
        )}
        <div>
          {first === "jira" && (
            <section>
              <h2 className="cmpGroup">Jira</h2>
              <ul />
            </section>
          )}
        </div>
        {first !== "sets" && (
          <section>
            <h2 className="cmpGroup">GitHub</h2>
            <ul />
          </section>
        )}
        <h2 className="cmpGroup">Collections</h2>
      </div>,
    );
    const rounded = new Set<Element>();
    styles.walkRules((rule) => {
      if (!rule.selector.includes(".cmpGroup")) return;
      rule.walkDecls("border-radius", () => {
        for (const heading of container.querySelectorAll(rule.selector)) rounded.add(heading);
      });
    });
    expect([...rounded]).toEqual([container.querySelector("h2")]);
  },
);
