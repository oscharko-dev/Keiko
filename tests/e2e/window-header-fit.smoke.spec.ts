// Window header fit regression smoke (#4596).
//
// A window header is a row of icon, title, path pill and window buttons. The path pill started at
// its full width and the title shrank first, so a Files window at its 290px default read "F…". A
// title that never shrinks instead pushes the window buttons out of the frame, where `.win-frame-clip`
// cuts them off. From 340px a window also shows its content zoom group, which clips at rest and paints
// its buttons outside a shrunk group on hover or focus. Declarations alone show none of this: this
// journey renders the real header with the shipped stylesheet at every supported window width and
// measures it. A layout box does not depend on `overflow`, so measuring the zoom buttons' boxes
// covers the hover and focus paint as well.
//
// Tagged @smoke so every engine in the required browser lanes proves the layout.

import { expect, test } from "@playwright/test";

const MIN_WINDOW_WIDTH = 150;
const MAX_WINDOW_WIDTH = 700;
// WindowFrame's HEADER_ZOOM_MIN_WIDTH_PX: the header shows the zoom group from this width up.
const ZOOM_MIN_WINDOW_WIDTH = 340;
// WindowsRegistry's default Chat History and Coding History widths.
const HISTORY_WINDOW_WIDTHS = [380, 400];
const TITLES = ["Files", "Coding Workbench", "A very long chat title that keeps going and going"];
const PATHS = ["/Users/person/Projects/Keiko/some/very/long/path/to/a/folder", "/a", null];

interface HeaderFit {
  readonly clipped: readonly string[];
  readonly zoomOverlaps: readonly string[];
  readonly zoomShown: number;
  readonly zoomCrampsTitle: readonly string[];
  readonly historyZoom: readonly boolean[];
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
      // The parts every window header has (icon, title, spacer, window buttons), plus the content
      // zoom group WindowFrame adds from ZOOM_MIN_WINDOW_WIDTH up.
      const buildFrame = (width: number, title: string, path: string | null): HTMLElement => {
        const frame = document.createElement("div");
        frame.className = "window";
        frame.style.cssText = `position:relative;width:${String(width)}px;overflow:hidden;`;
        const header = source.cloneNode(true) as HTMLElement;
        const kept = width >= input.zoomMin ? ".win-zoom, " : "";
        for (const child of [...header.children]) {
          if (!child.matches(`${kept}.win-ico, .win-title, .spacer, .win-traffic`)) child.remove();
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
      const overlaps = (a: DOMRect, b: DOMRect): boolean =>
        a.left < b.right - 0.5 && b.left < a.right - 0.5;
      const zoomOverlapsNeighbour = (frame: HTMLElement): boolean => {
        const zoom = frame.querySelector(".win-zoom");
        const title = frame.querySelector(".win-title")?.getBoundingClientRect();
        const buttons = frame.querySelector(".win-traffic")?.getBoundingClientRect();
        if (zoom === null || title === undefined || buttons === undefined) {
          throw new Error("window header has no zoom group, title or window buttons");
        }
        return [...zoom.children].some((control) => {
          const box = control.getBoundingClientRect();
          return overlaps(box, title) || overlaps(box, buttons);
        });
      };
      const zoomShown = (frame: HTMLElement): boolean =>
        (frame.querySelector(".win-zoom")?.getBoundingClientRect().width ?? 0) > 0;
      const titleTruncated = (frame: HTMLElement): boolean => {
        const node = frame.querySelector(".win-title");
        return node !== null && node.clientWidth < node.scrollWidth;
      };
      const host = document.createElement("div");
      host.style.cssText = "position:fixed;left:0;top:0;";
      document.body.appendChild(host);
      const clipped: string[] = [];
      const zoomOverlaps: string[] = [];
      const zoomCrampsTitle: string[] = [];
      let shown = 0;
      const measureZoom = (frame: HTMLElement, title: string, label: string): void => {
        if (zoomOverlapsNeighbour(frame)) zoomOverlaps.push(label);
        if (!zoomShown(frame)) return;
        shown += 1;
        // A header that shows the zoom group still has room for a mid-length title.
        if (title === input.midTitle && titleTruncated(frame)) zoomCrampsTitle.push(label);
      };
      for (const title of input.titles) {
        for (const path of input.paths) {
          for (let width = input.min; width <= input.max; width += 10) {
            const frame = host.appendChild(buildFrame(width, title, path));
            const label = `${String(width)}px "${title}" ${path ?? "-"}`;
            if (buttonsClipped(frame)) clipped.push(label);
            if (width >= input.zoomMin) measureZoom(frame, title, label);
            frame.remove();
          }
        }
      }
      // The default Chat History (380px) and Coding History (400px) windows name no folder and
      // must keep their zoom controls.
      const historyZoom = input.historyWidths.map((width: number) => {
        const frame = host.appendChild(buildFrame(width, "History", null));
        const shown = zoomShown(frame);
        frame.remove();
        return shown;
      });
      const filesTitle = host
        .appendChild(buildFrame(290, "Files", input.paths[0] ?? null))
        .querySelector(".win-title");
      if (filesTitle === null) throw new Error("window header has no title");
      const result = {
        clipped,
        zoomOverlaps,
        zoomShown: shown,
        zoomCrampsTitle,
        historyZoom,
        filesTitleWidth: filesTitle.clientWidth,
        filesTitleNeeded: filesTitle.scrollWidth,
      };
      host.remove();
      return result;
    },
    {
      titles: TITLES,
      paths: PATHS,
      min: MIN_WINDOW_WIDTH,
      max: MAX_WINDOW_WIDTH,
      zoomMin: ZOOM_MIN_WINDOW_WIDTH,
      midTitle: TITLES[1],
      historyWidths: HISTORY_WINDOW_WIDTHS,
    },
  );

  expect(fit.clipped).toEqual([]);
  expect(fit.zoomOverlaps).toEqual([]);
  expect(fit.zoomShown).toBeGreaterThan(0);
  expect(fit.zoomCrampsTitle).toEqual([]);
  expect(fit.historyZoom).toEqual([true, true]);
  expect(fit.filesTitleNeeded).toBeGreaterThan(0);
  expect(fit.filesTitleWidth).toBeGreaterThanOrEqual(fit.filesTitleNeeded);
});
