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
