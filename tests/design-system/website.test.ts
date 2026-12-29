// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { renderPage } from "../../site/export.js";

// Use the shipping page structure. Chromium exercises layout and timing in site/*.test.ts.
function loadPage(page: string): void {
  const html = readFileSync(new URL("../../site/" + page + ".html", import.meta.url), "utf8");
  const parsed = new DOMParser().parseFromString(renderPage(page, html), "text/html");
  document.documentElement.replaceChildren(parsed.head, parsed.body);
}

function element(selector: string): HTMLElement {
  const node = document.querySelector(selector);
  if (!(node instanceof HTMLElement)) throw new Error("Missing " + selector);
  return node;
}

class Preference extends EventTarget {
  matches = false;
  set(matches: boolean): void {
    this.matches = matches;
    this.dispatchEvent(new Event("change"));
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
  document.body.replaceChildren();
});

it("follows the OS until a choice, preserves keyboard navigation and copies the real commands", async () => {
  loadPage("index");
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  });
  const palette = new Preference();
  const compact = new Preference();
  vi.stubGlobal("matchMedia", (query: string) =>
    query.includes("color-scheme") ? palette : compact,
  );
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  await import("../../site/theme.js");
  document.dispatchEvent(new Event("DOMContentLoaded"));
  const button = element("#theme");
  palette.set(true);
  expect(button.getAttribute("aria-pressed")).toBe("true");
  button.click();
  palette.set(true);
  expect(document.documentElement.dataset.theme).toBe("light");
  expect(window.localStorage.getItem("keiko-site-theme")).toBe("light");
  storage.set("keiko-site-theme", "dark");
  window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  expect(button.getAttribute("aria-pressed")).toBe("true");
  const trigger = element(".sections summary");
  expect(element(".sections").hasAttribute("open")).toBe(true);
  compact.set(true);
  trigger.focus();
  trigger.click();
  // A queued breakpoint notification must preserve the reader’s manual choice.
  compact.dispatchEvent(new Event("change"));
  expect(element(".sections").hasAttribute("open")).toBe(true);
  element(".sections a").focus();
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  expect(document.activeElement).toBe(trigger);
  expect(element(".sections").hasAttribute("open")).toBe(false);
  compact.set(false);
  expect(document.activeElement).toBe(element(".sections a"));
  const copy = element(".copy-command button");
  copy.click();
  await Promise.resolve();
  expect(writeText).toHaveBeenCalledWith(element(".install-box code").textContent.trim());
  expect(element(".copy-command output").textContent).toBe("Commands copied.");
  writeText.mockRejectedValueOnce(new Error("No clipboard permission"));
  copy.click();
  await Promise.resolve();
  expect(element(".copy-command output").textContent).toContain("manually");
  expect(window.getSelection()?.toString()).toContain("keiko start");
  restrictedStorage(button);
});

function restrictedStorage(button: HTMLElement): void {
  const status = element("#theme-status");
  expect(status.getAttribute("role")).toBe("status");
  expect(status.textContent).toBe("");
  const deny = (): never => {
    throw new Error("Storage is disabled");
  };
  vi.stubGlobal("localStorage", { getItem: deny, setItem: deny });
  window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  expect(button.getAttribute("aria-pressed")).toBe("true");
  button.click();
  expect(status.textContent).toBe("Theme applies to this page only.");
  expect(button.hasAttribute("title")).toBe(false);
  expect(button.getAttribute("aria-pressed")).toBe("false");
  const save = vi.fn();
  vi.stubGlobal("localStorage", { getItem: deny, setItem: save });
  button.click();
  expect(save).toHaveBeenCalledWith("keiko-site-theme", "dark");
  expect(status.textContent).toBe("");
  vi.stubGlobal("localStorage", { getItem: () => "dark", setItem: deny });
  button.click();
  expect(status.textContent).toBe("Theme applies to this page only.");
  expect(button.hasAttribute("title")).toBe(false);
  window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  expect(status.textContent).toBe("");
  expect(button.getAttribute("aria-pressed")).toBe("true");
}

it.each(["docs", "blog"])("filters the %s contents without losing a way back", async (page) => {
  loadPage(page);
  await import("../../site/guide.js");
  const field = element(".finder input");
  if (!(field instanceof HTMLInputElement)) throw new Error("Missing input");
  const filter = (query: string): void => {
    field.value = query;
    field.dispatchEvent(new Event("input"));
  };
  filter("missing-topic");
  expect(element(".finder output").textContent).toMatch(/No matching/u);
  field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  expect(field.value).toBe("");
  expect(document.activeElement).toBe(field);
  filter(page === "docs" ? "proxy" : "workbench test");
  expect(element(".finder output").textContent).toMatch(/^1 /u);
  const link = element(
    page === "docs" ? ".chapters a:not([hidden])" : ".stories article:not([hidden]) a",
  );
  const follow = vi.spyOn(link, "click").mockImplementation(() => undefined);
  field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true }));
  expect(follow).not.toHaveBeenCalled();
  field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
  expect(follow).toHaveBeenCalledOnce();
  filter("a");
  expect(element(".finder output").textContent).toMatch(/(articles|guides)$/u);
  element(".finder button").click();
  expect(element(".finder output").textContent).toBe("");
  if (page === "docs") {
    document.dispatchEvent(new Event("scrollend"));
    expect(element(".chapters a[aria-current]").getAttribute("href")).toBe("#privacy");
  }
});

it("updates the guide after scrolling on browsers without scrollend", async () => {
  loadPage("docs");
  Object.defineProperty(document, "onscrollend", { configurable: true, value: undefined });
  vi.useFakeTimers();
  try {
    await import("../../site/guide.js");
    const before = window.location.href;
    const last = element('.chapters a[href="#privacy"]');
    expect(last.hasAttribute("aria-current")).toBe(false);
    document.dispatchEvent(new Event("scroll"));
    vi.advanceTimersByTime(75);
    document.dispatchEvent(new Event("scroll"));
    vi.advanceTimersByTime(75);
    expect(last.hasAttribute("aria-current")).toBe(false);
    vi.runOnlyPendingTimers();
    expect(last.getAttribute("aria-current")).toBe("location");
    expect(window.location.href).toBe(before);
  } finally {
    Reflect.deleteProperty(document, "onscrollend");
    vi.useRealTimers();
  }
});

it("uses the app type system for the product site and reading pages", () => {
  for (const name of ["site", "library"]) {
    const css = readFileSync(new URL("../../site/" + name + ".css", import.meta.url), "utf8");
    for (const declaration of css.matchAll(/\bfont(?:-family)?:\s*([^;}]+)/gu)) {
      expect(declaration[1]).toMatch(/(?:inherit|var\(--font-(?:ui|mono)\))$/u);
    }
  }
});
