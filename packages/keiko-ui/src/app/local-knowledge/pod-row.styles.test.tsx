import { readFileSync } from "node:fs";
import { join } from "node:path";
import { render, screen } from "@testing-library/react";
import { parse } from "postcss";
import { expect, it, vi } from "vitest";
import { PodRowActions, PodTrashButton } from "./pod-row";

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

it("keeps one action column for short and long next steps and wraps the label", () => {
  const sizes: string[] = [];
  styles.walkRules(".cmpPodActions .cmpNext", (rule) => {
    const properties: Record<string, string> = {};
    rule.walkDecls((declaration) => {
      properties[declaration.prop] = declaration.value;
      if (declaration.prop === "inline-size") sizes.push(declaration.value);
    });
    expect(properties).toMatchObject({
      "white-space": "normal",
      "overflow-wrap": "anywhere",
      "min-inline-size": "0",
    });
    expect(properties).not.toHaveProperty("width");
  });
  expect(sizes).toEqual([expect.stringMatching(/^var\(--pod-action-width,/u)]);
});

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

it("uses the same compact control height for the next step, Delete and More", () => {
  render(
    <PodRowActions
      next={{ label: "Add documents", ariaLabel: "Add documents to Docs", onClick: vi.fn() }}
      trash={
        <PodTrashButton label="Delete Docs" title="Delete" disabled={false} onClick={vi.fn()} />
      }
      menuLabel="More for Docs"
      menuItems={[{ key: "show", label: "Show", onSelect: vi.fn() }]}
      busy={false}
    />,
  );
  expect(screen.getAllByRole("button").map((button) => button.dataset.size)).toEqual([
    "sm",
    "sm",
    "sm",
  ]);
  styles.walkRules(".cmpPodActions .cmpNext", (rule) => {
    expect(rule.toString()).toContain("min-height: var(--control-height-sm)");
  });
});

it("keeps Pod controls on shared buttons, inline messages and the shared dialog shell", () => {
  const sources = [
    "connector-graph.tsx",
    "capsule-set-compose.tsx",
    "delete-pod-dialog.tsx",
    "disconnect-dialog.tsx",
    "embedding-migration-panel.tsx",
    "[capsuleId]/broad-folder-confirm.tsx",
    "[capsuleId]/add-documents.tsx",
    "capsule-detail.module.css",
  ];
  for (const file of sources) {
    const source = readFileSync(join(import.meta.dirname, file), "utf8");
    expect(source, file).not.toMatch(/\b(?:lk-btn|mc-dialog|cmpMsg\w*)\b/u);
  }
});
