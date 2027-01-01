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

it("keeps the retired folder choice out of readiness and explains Windows commands in both languages", () => {
  const html = readFileSync(new URL("../../design-system/messages.html", import.meta.url), "utf8");
  const { window } = new JSDOM(html, {
    runScripts: "dangerously",
    url: "https://example.invalid/",
  });
  try {
    const { document } = window;
    const examples = Array.from(document.querySelectorAll("td.ex"))
      .map((cell) => cell.textContent)
      .join(" ")
      .replaceAll(/\s+/gu, " ");
    expect(examples).not.toContain("This folder can’t use this option on this drive");
    expect(examples).not.toContain("The protection setting stays unchanged.");
    expect(examples).not.toContain(
      "Dieser Ordner kann diese Option auf diesem Laufwerk nicht nutzen",
    );
    expect(examples).not.toContain("Die Schutzeinstellung bleibt unverändert.");
    expect(document.querySelector('td.ex a[href="#notices"]')?.textContent).toBe(
      "Show once per installation",
    );
    const notice = document.querySelector('[data-copy="info.own.tt"]')?.closest(".c-msg--info");
    if (!notice) throw new Error("Windows information notice missing");
    const status = notice.querySelector("output");
    if (!status) throw new Error("Windows notice has no status");
    const words = () => status.textContent.replaceAll(/\s+/gu, " ").trim();
    expect(words()).toContain("Commands run without a sandbox on Windows");
    expect(words()).toContain(
      "The model runs commands with your Windows account’s permissions. The mode you choose still decides when Keiko asks for approval.",
    );
    expect(notice.querySelector("button").getAttribute("aria-label")).toBe("Close notice");
    document.querySelector('[data-lang-set="de"]').click();
    expect(words()).toContain("Unter Windows laufen Befehle ohne Sandbox");
    expect(words()).toContain(
      "Das Modell führt Befehle mit den Rechten deines Windows-Kontos aus. Der gewählte Modus bestimmt weiterhin, wann Keiko um Freigabe fragt.",
    );
    expect(notice.querySelector("button").getAttribute("aria-label")).toBe("Hinweis schließen");
  } finally {
    window.close();
  }
});
