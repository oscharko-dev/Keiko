import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { JSDOM } from "jsdom";
import { expect, it } from "vitest";

const html = readFileSync(new URL("../../design-system/messages.html", import.meta.url), "utf8");

it("shows automatic recovery alongside the optional retry action", () => {
  const page = JSDOM.fragment(html);
  const error = page.querySelector("#toasts .c-toast--danger[role=alert]");
  expect(error?.querySelector(".ts")?.textContent).toMatch(/retrying automatically/iu);
  expect(error?.querySelector("button")?.textContent).toMatch(/retry now/iu);
  expect(page.querySelector("#toasts .muted-cap")?.textContent).toMatch(/retries by itself/u);
});

it("distinguishes all five levels without colour and demonstrates warning and hint placement", () => {
  const page = JSDOM.fragment(html);
  const strip = page.querySelector("#level-strip");
  expect(strip?.getAttribute("style")).toContain("grayscale(1)");
  const levels = Array.from(strip?.querySelectorAll("li") ?? []);
  expect(levels.map((level) => level.textContent.trim())).toEqual([
    "Error",
    "Warning",
    "Hint",
    "Info",
    "Success",
  ]);
  const icons = levels.map((level) => level.querySelector(".ico")?.getAttribute("data-licon"));
  expect(icons.every(Boolean)).toBe(true);
  expect(new Set(icons).size).toBe(levels.length);
  expect(page.querySelector("#banners .c-banner--warn button")?.textContent).toContain("Restart");
  expect(page.querySelector(".c-toast--warn .ts")?.textContent).toContain("reconnected");
  expect(page.querySelector("#narrow-hint .c-msg--hint")).toBeTruthy();
  expect(
    page.querySelector('#toasts figure:has(.c-toast--hint) a[href="#narrow-hint"]'),
  ).toBeTruthy();
});
