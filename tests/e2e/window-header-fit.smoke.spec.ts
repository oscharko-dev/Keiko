// Window header fit regression smoke (#4596).
//
// A window header is a row of icon, title, path pill and window buttons. The path pill started at
// its full width and the title shrank first, so a Files window at its 290px default read "F…". A
// title that never shrinks instead pushes the window buttons out of the frame, where `.win-frame-clip`
// cuts them off. Declarations alone do not show either: this journey renders the real header with the
// shipped stylesheet at every supported window width and measures it.
//
// Tagged @smoke so every engine in the required browser lanes proves the layout.

import { expect, test } from "@playwright/test";

const MIN_WINDOW_WIDTH = 150;
const MAX_WINDOW_WIDTH = 700;
const TITLES = ["Files", "Coding Workbench", "A very long chat title that keeps going and going"];
const PATHS = ["/Users/person/Projects/Keiko/some/very/long/path/to/a/folder", "/a", null];

interface HeaderFit {
  readonly clipped: readonly string[];
  readonly filesTitleWidth: number;
  readonly filesTitleNeeded: number;
}

test("window header @smoke — titles stay readable and the window buttons stay inside the frame", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Chat History", exact: true }).click();
  const head = page.locator(".window[data-window-id] .win-head").first();
  await expect(head).toBeVisible({ timeout: 30_000 });

  const fit = await head.evaluate(
    (source, input): HeaderFit => {
      // The parts every window header has (icon, title, spacer, window buttons); the Chat History
      // header also carries content zoom controls, which a Files window lacks.
      const buildFrame = (width: number, title: string, path: string | null): HTMLElement => {
        const frame = document.createElement("div");
        frame.className = "window";
        frame.style.cssText = `position:relative;width:${String(width)}px;overflow:hidden;`;
        const header = source.cloneNode(true) as HTMLElement;
        for (const child of [...header.children]) {
          if (!child.matches(".win-ico, .win-title, .spacer, .win-traffic")) child.remove();
        }
        const titleNode = header.querySelector(".win-title");
        if (titleNode === null) throw new Error("window header has no title");
        titleNode.textContent = title;
        if (path !== null) {
          // The markup WindowFrame renders for a window that names a folder.
          const pill = document.createElement("span");
          pill.className = "win-sub mono";
          const text = document.createElement("span");
          text.className = "win-sub-text";
          text.textContent = path;
          pill.appendChild(text);
          titleNode.after(pill);
        }
        frame.appendChild(header);
        return frame;
      };
      const buttonsClipped = (frame: HTMLElement): boolean => {
        const buttons = frame.querySelector(".win-traffic")?.getBoundingClientRect();
        if (buttons === undefined) throw new Error("window header has no window buttons");
        return buttons.right > frame.getBoundingClientRect().right + 0.5;
      };
      const host = document.createElement("div");
      host.style.cssText = "position:fixed;left:0;top:0;";
      document.body.appendChild(host);
      const clipped: string[] = [];
      for (const title of input.titles) {
        for (const path of input.paths) {
          for (let width = input.min; width <= input.max; width += 10) {
            const frame = host.appendChild(buildFrame(width, title, path));
            if (buttonsClipped(frame)) clipped.push(`${String(width)}px "${title}" ${path ?? "-"}`);
            frame.remove();
          }
        }
      }
      const filesTitle = host
        .appendChild(buildFrame(290, "Files", input.paths[0] ?? null))
        .querySelector(".win-title");
      if (filesTitle === null) throw new Error("window header has no title");
      const result = {
        clipped,
        filesTitleWidth: filesTitle.clientWidth,
        filesTitleNeeded: filesTitle.scrollWidth,
      };
      host.remove();
      return result;
    },
    { titles: TITLES, paths: PATHS, min: MIN_WINDOW_WIDTH, max: MAX_WINDOW_WIDTH },
  );

  expect(fit.clipped).toEqual([]);
  expect(fit.filesTitleNeeded).toBeGreaterThan(0);
  expect(fit.filesTitleWidth).toBeGreaterThanOrEqual(fit.filesTitleNeeded);
});
