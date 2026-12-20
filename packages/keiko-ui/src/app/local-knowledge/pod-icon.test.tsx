import { render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { GitHubMark, PodIcon, PodMark, PodSetMark } from "./pod-icon";

const SPEC = readFileSync(
  resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../../../../../design-system/knowledge-pods.html",
  ),
  "utf8",
);

/** The `d` attributes of one `<symbol>` in the approved spec page. */
function specPaths(symbolId: string): readonly string[] {
  const start = SPEC.indexOf(`id="${symbolId}"`);
  if (start < 0) throw new Error(`The spec has no symbol ${symbolId}.`);
  const symbol = SPEC.slice(start, SPEC.indexOf("</symbol>", start));
  return [...symbol.matchAll(/\sd="([^"]+)"/gu)].map((match) => match[1] ?? "");
}

function paths(container: HTMLElement): readonly string[] {
  return [...container.querySelectorAll("path")].map((path) => path.getAttribute("d") ?? "");
}

describe("Knowledge Pod marks", () => {
  it("draws the GitHub mark from the spec's Octicons path in currentColor", () => {
    const { container } = render(<GitHubMark />);
    const path = container.querySelector("path");
    expect(path).toHaveAttribute("fill", "currentColor");
    expect(paths(container)).toEqual(specPaths("mark-github"));
    expect(container.querySelector("img")).toBeNull();
  });

  it("draws the collection mark as stacked hexagons from the spec, stroke 1.7, round joins", () => {
    const { container } = render(<PodSetMark />);
    const svg = container.querySelector("svg");
    expect(svg).toHaveAttribute("viewBox", "0 0 20 20");
    expect(svg).toHaveAttribute("stroke", "currentColor");
    expect(svg).toHaveAttribute("stroke-width", "1.7");
    expect(svg).toHaveAttribute("stroke-linecap", "round");
    expect(svg).toHaveAttribute("stroke-linejoin", "round");
    expect(paths(container)).toEqual(specPaths("mark-pod-set"));
  });

  it("keeps the document pod hexagon in the colour of its container", () => {
    const { container } = render(<PodMark />);
    expect(container.querySelector("path")).toHaveAttribute("stroke", "currentColor");
  });

  it("hides a mark beside a visible name and names a mark that stands alone", () => {
    const { container, rerender } = render(<PodSetMark />);
    expect(container.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
    expect(screen.queryByRole("img")).toBeNull();
    rerender(<PodSetMark label="Collection" />);
    expect(screen.getByRole("img", { name: "Collection" })).toBeInTheDocument();
    rerender(<GitHubMark label="GitHub" />);
    expect(screen.getByRole("img", { name: "GitHub" })).toBeInTheDocument();
  });

  it("gives each kind its own mark, with Jira named by its trademark", () => {
    const { container, rerender } = render(<PodIcon kind="capsule-set" />);
    expect(paths(container)).toEqual(specPaths("mark-pod-set"));
    rerender(<PodIcon kind="github-live" />);
    expect(paths(container)).toEqual(specPaths("mark-github"));
    rerender(<PodIcon kind="jira-live" />);
    expect(screen.getByRole("img", { name: "Jira" })).toHaveAttribute(
      "src",
      "/assets/brands/jira.svg?v=ad20a139",
    );
    rerender(<PodIcon kind="capsule" size={24} />);
    expect(container.querySelector("svg")).toHaveAttribute("width", "24");
  });
});
