import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { GitEditorDiffLine } from "@oscharko-dev/keiko-contracts";

import { DiffLineContent } from "./diffLineContent";

function line(text: string): GitEditorDiffLine {
  return { kind: "add", oldLine: null, newLine: 1, text };
}

describe("DiffLineContent", () => {
  it("colours a line of ordinary length", () => {
    const { container } = render(<DiffLineContent line={line("const a = 1;")} lang="ts" />);
    expect(container.querySelectorAll("span").length).toBeGreaterThan(0);
    expect(container).toHaveTextContent("const a = 1;");
  });

  it("colours a line up to the bound, not one character more", () => {
    const text = `const a = "${"x".repeat(1_988)}"`;
    expect(text).toHaveLength(2_000);
    const colouredParts = (shown: string): number =>
      render(<DiffLineContent line={line(shown)} lang="ts" />).container.querySelectorAll("span")
        .length;
    expect(colouredParts(text)).toBeGreaterThan(0);
    expect(colouredParts(`${text};`)).toBe(0);
  });

  it("shows a very long line whole and plain, as one piece of text", () => {
    const text = "const a=1;".repeat(1_000);
    const { container } = render(<DiffLineContent line={line(text)} lang="ts" />);
    expect(container.textContent).toBe(text);
    expect(container.querySelectorAll("span")).toHaveLength(0);
  });
});
