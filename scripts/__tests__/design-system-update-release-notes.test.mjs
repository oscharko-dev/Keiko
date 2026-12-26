import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { JSDOM } from "jsdom";
import { expect, it } from "vitest";

it("links the update experience directly to the interactive release notes", () => {
  const reference = new URL("../../docs/design-system/update-experience.md", import.meta.url);
  const markdown = readFileSync(reference, "utf8");
  const href = /\[interactive\s+example\]\(([^)]+)\)/u.exec(markdown)?.[1];
  expect(href).toBeDefined();
  const target = new URL(href, reference);
  const { window } = new JSDOM(readFileSync(target, "utf8"));
  try {
    const example = window.document.getElementById(target.hash.slice(1));
    for (const locale of ["en", "de"]) {
      const rows = example?.querySelectorAll(`:scope > details[lang="${locale}"] .c-fold-toggle`);
      expect(rows?.length).toBe(6);
    }
  } finally {
    window.close();
  }
});
