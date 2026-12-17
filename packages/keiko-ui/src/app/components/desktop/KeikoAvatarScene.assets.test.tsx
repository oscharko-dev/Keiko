import { readFileSync } from "node:fs";
import { join } from "node:path";
import { render } from "@testing-library/react";
import { parse } from "postcss";
import { describe, expect, it, vi } from "vitest";
import { KeikoAvatarScene, WorkspaceEmptyScene } from "./KeikoAvatarScene";

// The static export serves `public/` at the site root, so a rendered `/avatar/x.png` is the file
// `public/avatar/x.png`. Reading it here proves the URL the browser requests resolves to an image.
const PUBLIC_ROOT = join(import.meta.dirname, "../../../../public");
const PNG_SIGNATURE = "89504e470d0a1a0a";

interface PngSize {
  readonly width: number;
  readonly height: number;
}

function pngSize(url: string): PngSize {
  expect(url.startsWith("/avatar/")).toBe(true);
  const bytes = readFileSync(join(PUBLIC_ROOT, url));
  expect(bytes.subarray(0, 8).toString("hex")).toBe(PNG_SIGNATURE);
  expect(bytes.subarray(12, 16).toString("latin1")).toBe("IHDR");
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

function renderedImage(scene: "workspace" | "workbench"): HTMLImageElement {
  const { container } = render(
    scene === "workspace" ? (
      <WorkspaceEmptyScene onNewChat={vi.fn()} />
    ) : (
      <KeikoAvatarScene scene="workbench" />
    ),
  );
  const image = container.querySelector("img");
  if (image === null) throw new Error(`the ${scene} scene rendered no picture`);
  return image;
}

function srcSetEntries(srcSet: string): ReadonlyMap<string, string> {
  return new Map(
    srcSet.split(",").map((entry) => {
      const [url = "", density = ""] = entry.trim().split(/\s+/u);
      return [density, url] as const;
    }),
  );
}

describe("KeikoAvatarScene assets", () => {
  it.each(["workspace", "workbench"] as const)(
    "serves the %s scene's 1x and 2x pictures at their declared intrinsic sizes",
    (scene) => {
      const image = renderedImage(scene);
      const declared = {
        width: Number(image.getAttribute("width")),
        height: Number(image.getAttribute("height")),
      };
      const src = image.getAttribute("src") ?? "";
      const densities = srcSetEntries(image.getAttribute("srcset") ?? "");

      expect([...densities.keys()]).toEqual(["1x", "2x"]);
      expect(densities.get("1x")).toBe(src);
      expect(pngSize(src)).toEqual(declared);
      expect(pngSize(densities.get("2x") ?? "")).toEqual({
        width: declared.width * 2,
        height: declared.height * 2,
      });
    },
  );
});

describe("KeikoAvatarScene focus ring", () => {
  it("draws the action's focus ring inside its own box, which the workspace does not clip", () => {
    const css = parse(
      readFileSync(join(import.meta.dirname, "KeikoAvatarScene.module.css"), "utf8"),
    );
    const declarations = new Map<string, Record<string, string>>();
    css.walkRules((rule) => {
      for (const selector of rule.selectors) {
        const values = declarations.get(selector) ?? {};
        rule.walkDecls((declaration) => {
          values[declaration.prop] = declaration.value;
        });
        declarations.set(selector, values);
      }
    });
    const focus = declarations.get(".cmpAvatarAction:focus-visible") ?? {};
    const action = declarations.get(".cmpAvatarAction") ?? {};

    expect(focus.outline).toContain("var(--focus-width, 2px)");
    // A negative offset of at least the ring's width keeps the whole ring inside the button, and
    // the button never grows past its container, so no ancestor's overflow can cut the ring off.
    expect(focus["outline-offset"]).toBe("calc(-1 * var(--focus-width, 2px))");
    expect(action["max-width"]).toBe("100%");
    expect(action.padding).toBe("var(--space-2)");
  });
});
