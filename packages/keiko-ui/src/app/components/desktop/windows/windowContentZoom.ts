"use client";

import { createContext, useContext } from "react";

/**
 * The reading scale a window's content is shown at (its content zoom). A viewer that a window opens
 * above the workspace is portaled outside the window's scaled frame, so it reads this scale and
 * shows its content at the same size the person chose for that window (#4698 review). Outside a
 * window the scale is 1.
 */
const WindowContentZoomContext = createContext(1);

export const WindowContentZoomProvider = WindowContentZoomContext.Provider;

export function useWindowContentZoom(): number {
  return useContext(WindowContentZoomContext);
}
