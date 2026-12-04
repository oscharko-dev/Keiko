import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { GitEditorDiffLine as DiffLine } from "@oscharko-dev/keiko-contracts";
import styles from "./diffPresentation.module.css";
import { DiffSplitRows } from "./diffSplitView";
import { DiffLineContent } from "./diffLineContent";

const line = (kind: DiffLine["kind"], text: string): DiffLine => ({
  kind,
  text,
  oldLine: kind === "add" ? null : 1,
  newLine: kind === "del" ? null : 1,
});

const local = (name: string): string => {
  const value = styles[name];
  if (value === undefined) throw new Error(`Missing module class ${name}`);
  return value;
};

describe("the side-by-side diff's own style hooks", () => {
  it("marks each cell, its number, gutter and text with the module's classes", () => {
    const { container } = render(
      <DiffSplitRows
        lines={[line("del", "old  value"), line("add", "new  value")]}
        lang="ts"
        spans={new Map([[1, [{ start: 0, end: 3 }]]])}
        labels={undefined}
      />,
    );
    const [removed, added] = container.querySelectorAll(`.${local("cmp-diff-split-cell")}`);
    expect(removed?.classList.contains(local("cmp-diff-split-del"))).toBe(true);
    expect(added?.classList.contains(local("cmp-diff-split-add"))).toBe(true);
    for (const part of ["num", "gutter", "src"])
      expect(container.querySelectorAll(`.${local(`cmp-diff-split-${part}`)}`)).toHaveLength(2);
    // A wrapping half keeps no unbreakable run of spaces.
    expect(container.querySelector(".hl-ws")).toBeNull();
    const changed = container.querySelector("mark");
    expect(changed?.classList.contains(local("cmp-diff-emph-add"))).toBe(true);
  });

  it("keeps the unbreakable spaces and marks a removed change in the unified view", () => {
    const { container } = render(
      <code>
        <DiffLineContent
          line={line("del", "old  value")}
          lang="ts"
          spans={[{ start: 0, end: 3 }]}
        />
      </code>,
    );
    expect(container.querySelector(".hl-ws")).not.toBeNull();
    const changed = container.querySelector("mark");
    expect(changed?.classList.contains(local("cmp-diff-emph-del"))).toBe(true);
    expect(changed?.classList.contains(local("cmp-diff-emph-add"))).toBe(false);
  });
});
