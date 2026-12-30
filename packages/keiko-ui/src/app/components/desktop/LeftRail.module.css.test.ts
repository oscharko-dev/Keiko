// The two capped rail launchers (New chat, Coding Workbench) sit close together and each carries an
// open-count badge over its top-right corner (2026-12-18). This pins the geometry that keeps the
// lower launcher's badge, ring included, clear of the upper launcher at every count up to the
// limit. Every number is read from the shipped stylesheets, never restated here.

import postcss, { type Declaration, type Root } from "postcss";
import { dirname, resolve } from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { readStylesheet } from "../../../../read-stylesheet.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const rail = postcss.parse(readFileSync(resolve(here, "LeftRail.module.css"), "utf8"));
const globals = postcss.parse(readStylesheet(resolve(here, "../../globals.css")));

function declaration(root: Root, selector: string, property: string): string {
  let value: string | undefined;
  root.walkRules((rule) => {
    if (rule.selector !== selector || rule.parent?.type !== "root") return;
    rule.walkDecls(property, (decl: Declaration) => {
      value = decl.value;
    });
  });
  if (value === undefined) throw new Error(`${selector} has no ${property}`);
  return value;
}

function rootToken(name: string): string {
  let value: string | undefined;
  globals.walkDecls(name, (decl) => {
    if (value === undefined && decl.parent?.type === "rule" && decl.parent.selector === ":root") {
      value = decl.value;
    }
  });
  if (value === undefined) throw new Error(`${name} is not a root token`);
  return value;
}

function px(value: string): number {
  const token = /^var\((--[\w-]+)\)$/u.exec(value.trim());
  if (token?.[1] !== undefined) return px(rootToken(token[1]));
  const length = /^(-?\d+(?:\.\d+)?)px$/u.exec(value.trim());
  if (length?.[1] === undefined) throw new Error(`Not a pixel length: ${value}`);
  return Number(length[1]);
}

function ringWidth(boxShadow: string): number {
  const ring = /0 0 0 (\d+(?:\.\d+)?)px var\(--nav-surface\)/u.exec(boxShadow);
  if (ring?.[1] === undefined) throw new Error("The badge has no surface ring");
  return Number(ring[1]);
}

describe("LeftRail capped launcher geometry", () => {
  it("keeps the lower badge and its ring clear of the upper launcher", () => {
    const gap = px(declaration(rail, ".cmpCappedGroup", "gap"));
    const overhang = -px(declaration(rail, ".cmpBadge", "top"));
    const ring = ringWidth(declaration(rail, ".cmpBadge", "box-shadow"));
    expect(overhang).toBeGreaterThan(0);
    expect(gap).toBeGreaterThan(overhang + ring);
  });

  it("keeps the count and its ring inside the narrowest rail", () => {
    const side = px(declaration(globals, ".rail-new", "width"));
    const inset = px(declaration(rail, ".cmpBadge", "right"));
    const ring = ringWidth(declaration(rail, ".cmpBadge", "box-shadow"));
    expect(inset + (44 - side) / 2).toBeGreaterThanOrEqual(ring);
  });

  it("distinguishes an open launcher by shape in forced colours", () => {
    const borders: string[] = [];
    rail.walkAtRules("media", (media) => {
      if (media.params !== "(forced-colors: active)") return;
      media.walkRules('.cmpOutline[data-open="true"]', (rule) => {
        rule.walkDecls("border-style", (decl) => {
          borders.push(decl.value);
        });
      });
    });
    expect(borders).toContain("dashed");
  });

  it("keeps the pair closer to each other than to Files, so it reads as one group", () => {
    const pairGap = px(declaration(rail, ".cmpCappedGroup", "gap"));
    const filesGap = px(declaration(rail, ".cmpUnlimited", "margin-top"));
    expect(filesGap).toBeGreaterThan(pairGap);
  });
});
