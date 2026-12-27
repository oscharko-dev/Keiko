import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { JSDOM } from "jsdom";
import { expect, it } from "vitest";

it("uses a native status element for the diagnostic readiness example", () => {
  const html = readFileSync(new URL("../../design-system/messages.html", import.meta.url), "utf8");
  const { window } = new JSDOM(html);
  try {
    const notice = window.document.querySelector(".c-banner--notice-row");
    const message = notice?.querySelector('[data-copy="place.diagnostic"]');
    const action = notice?.querySelector('[data-copy="place.createReport"]');
    expect(message?.tagName).toBe("OUTPUT");
    expect(action?.tagName).toBe("BUTTON");
    expect(action?.closest("output")?.tagName).toBeUndefined();
  } finally {
    window.close();
  }
});
