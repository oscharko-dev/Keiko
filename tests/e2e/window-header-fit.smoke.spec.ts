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

import { expect, test, type Locator } from "@playwright/test";

const MIN_WINDOW_WIDTH = 150;
const MAX_WINDOW_WIDTH = 700;
// WindowFrame's HEADER_ZOOM_MIN_WIDTH_PX: the header shows the zoom group from this width up.
const ZOOM_MIN_WINDOW_WIDTH = 340;
// WindowsRegistry's default Chat History and Coding History widths.
const HISTORY_WINDOW_WIDTHS = [380, 400];
const TITLES = ["Files", "Coding Workbench", "A very long chat title that keeps going and going"];
const PATHS = ["/Users/person/Projects/Keiko/some/very/long/path/to/a/folder", "/a", null];
// WindowFrame's content zoom steps other than 100%.
const ZOOMS = [0.5, 0.6, 0.7, 0.8, 0.9, 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 1.9, 2];

interface HeaderFit {
  readonly clipped: readonly string[];
  readonly zoomOverlaps: readonly string[];
  readonly zoomShown: number;
  readonly zoomCrampsTitle: readonly string[];
  readonly historyZoom: readonly boolean[];
  readonly zoomedClipped: readonly string[];
  readonly zoomedWithoutReset: readonly string[];
  readonly zoomedOverlaps: readonly string[];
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
      const buildFrame = (
        width: number,
        title: string,
        path: string | null,
        zoom = 1,
      ): HTMLElement => {
        const frame = document.createElement("div");
        frame.className = "window";
        frame.style.cssText = `position:relative;width:${String(width)}px;overflow:hidden;`;
        // WindowFrame scales the whole window content, header included: the header is laid out in
        // width / zoom and drawn scaled by the zoom.
        const content = document.createElement("div");
        content.style.cssText = `width:${String(width / zoom)}px;transform:scale(${String(zoom)});transform-origin:0 0;`;
        frame.appendChild(content);
        const header = source.cloneNode(true) as HTMLElement;
        if (zoom === 1) header.removeAttribute("data-zoomed");
        else header.setAttribute("data-zoomed", "true");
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
        content.appendChild(header);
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
      // A zoomed window keeps its zoom reset and its window buttons at every width that shows the
      // group, and nothing in its header overlaps them.
      const zoomedClipped: string[] = [];
      const zoomedWithoutReset: string[] = [];
      const zoomedOverlaps: string[] = [];
      const resetMissing = (frame: HTMLElement): boolean => {
        const reset = frame.querySelector(".win-zpct")?.getBoundingClientRect();
        const right = frame.getBoundingClientRect().right;
        return reset === undefined || reset.width === 0 || reset.right > right + 0.5;
      };
      const measureZoomed = (zoom: number, title: string, path: string | null): void => {
        for (let width = input.zoomMin; width <= input.max; width += 20) {
          const frame = host.appendChild(buildFrame(width, title, path, zoom));
          const label = `${String(width)}px ${String(zoom * 100)}% "${title}" ${path ?? "-"}`;
          if (buttonsClipped(frame)) zoomedClipped.push(label);
          if (resetMissing(frame)) zoomedWithoutReset.push(label);
          if (zoomOverlapsNeighbour(frame)) zoomedOverlaps.push(label);
          frame.remove();
        }
      };
      const measureZoomStep = (zoom: number): void => {
        for (const title of input.titles) {
          for (const path of input.paths) measureZoomed(zoom, title, path);
        }
      };
      input.zooms.forEach(measureZoomStep);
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
        zoomedClipped,
        zoomedWithoutReset,
        zoomedOverlaps,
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
      zooms: ZOOMS,
    },
  );

  expect(fit.clipped).toEqual([]);
  expect(fit.zoomOverlaps).toEqual([]);
  expect(fit.zoomShown).toBeGreaterThan(0);
  expect(fit.zoomCrampsTitle).toEqual([]);
  expect(fit.historyZoom).toEqual([true, true]);
  expect(fit.zoomedClipped).toEqual([]);
  expect(fit.zoomedWithoutReset).toEqual([]);
  expect(fit.zoomedOverlaps).toEqual([]);
  expect(fit.filesTitleNeeded).toBeGreaterThan(0);
  expect(fit.filesTitleWidth).toBeGreaterThanOrEqual(fit.filesTitleNeeded);
});

// The header is part of the zoomed window content, so zooming in narrows the header's own layout box:
// a 380px window at 110% lays its header out in 344px. No zoom step and no narrower browser may take
// away the controls that undo it, and a keyboard user keeps focus on them.
for (const name of ["Chat History", "Coding History"]) {
  test(`window header @smoke — ${name} keeps its zoom reset after Zoom in`, async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name, exact: true }).click();
    const frame = page.locator(".window[data-window-id]").filter({
      has: page.getByRole("button", { name: `Close ${name} window`, exact: true }),
    });
    const zoomIn = frame.getByRole("button", { name: `Zoom ${name} content in`, exact: true });
    const reset = (percent: number): Locator =>
      frame.getByRole("button", {
        name: `${String(percent)}% — reset ${name} content zoom`,
        exact: true,
      });
    const inside = async (control: Locator): Promise<boolean> =>
      control.evaluate((node) => {
        const box = node.getBoundingClientRect();
        const window = node.closest(".window")?.getBoundingClientRect();
        return (
          window !== undefined &&
          box.width > 0 &&
          box.left >= window.left - 0.5 &&
          box.right <= window.right + 0.5
        );
      });
    const focused = async (control: Locator): Promise<boolean> =>
      control.evaluate((node) => node === document.activeElement);
    const close = frame.getByRole("button", { name: `Close ${name} window`, exact: true });
    await expect(reset(100)).toBeVisible({ timeout: 30_000 });
    // Zoom in from the keyboard for as long as the header offers the button. The zoom in/out
    // buttons give way only once the header is too narrow for anything but the reset (from 190% in
    // a 380px window); the step that hides or disables the focused button hands focus to the reset.
    await zoomIn.focus();
    let percent = 100;
    while (percent < 200 && (await zoomIn.isVisible()) && (await zoomIn.isEnabled())) {
      await page.keyboard.press("Enter");
      percent += 10;
      await expect(reset(percent)).toBeVisible();
      expect(await inside(reset(percent)), `${name} reset at ${String(percent)}%`).toBe(true);
      const kept = (await zoomIn.isVisible()) && (await zoomIn.isEnabled());
      expect(await focused(kept ? zoomIn : reset(percent)), `focus at ${String(percent)}%`).toBe(
        true,
      );
    }
    expect(percent).toBeGreaterThanOrEqual(190);
    // A narrower browser reflows the zoomed window: its reset and Close button stay reachable, and
    // a focused minimize button that the tight header gives up hands focus to the reset (Coding
    // History at 200% in a 400px browser).
    const minimize = frame.getByRole("button", { name: `Minimize ${name} window`, exact: true });
    await minimize.focus();
    const viewport = page.viewportSize();
    await page.setViewportSize({ width: 400, height: viewport?.height ?? 900 });
    // The window scales with the workspace (#4756) one frame after the browser narrowed. Measured
    // before that, the header still has its old width and its minimize button.
    await expect
      .poll(
        () => frame.evaluate((node) => node.getBoundingClientRect().right <= window.innerWidth),
        { message: `${name} reflow in a 400px browser` },
      )
      .toBe(true);
    await expect(reset(percent)).toBeVisible();
    expect(await inside(reset(percent)), `${name} reset in a 400px browser`).toBe(true);
    expect(await inside(close), `${name} Close in a 400px browser`).toBe(true);
    // Focus stays on minimize while the header keeps it and moves to the reset once it is gone.
    const minimizeKept = await minimize.isVisible();
    await expect
      .poll(() => focused(minimizeKept ? minimize : reset(percent)), {
        message: `${name} focus after the reflow`,
      })
      .toBe(true);
    await reset(percent).focus();
    // Resetting from the keyboard unmounts the group in the narrowed window; focus stays in it.
    await page.keyboard.press("Enter");
    await expect
      .poll(() =>
        frame
          .locator(".win-content-zoom")
          .evaluate((node) => new DOMMatrixReadOnly(getComputedStyle(node).transform).a),
      )
      .toBe(1);
    await expect
      .poll(() => frame.evaluate((node) => node.contains(document.activeElement)), {
        message: `${name} focus after the keyboard reset`,
      })
      .toBe(true);
    if (viewport !== null) await page.setViewportSize(viewport);
  });
}
