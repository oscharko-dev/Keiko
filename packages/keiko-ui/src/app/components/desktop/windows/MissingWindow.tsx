import type { ReactNode } from "react";
import { MissingPartMessage } from "../MissingPartNotice";
import type { AppWindow } from "./types";

interface MissingWindowProps {
  readonly win: Pick<AppWindow, "id" | "x" | "y" | "w" | "h" | "z">;
  readonly reload?: (() => void) | undefined;
}

/**
 * Stands in for the window frame when its chunk is gone, most often because Keiko was updated while
 * the page was open. Every window needs the frame, so each one says so in its own place; the rail,
 * the header and the arrangement stay, and the reload brings the windows back. It must not load
 * anything itself: the rest of the old build is gone as well, the error report included. The
 * workspace therefore fetches this file while that build is still there.
 */
export function MissingWindow({ win, reload }: MissingWindowProps): ReactNode {
  return (
    <section
      className="window lk-empty"
      role="alert"
      data-window-id={win.id}
      data-window-chunk="missing"
      style={{
        width: win.w,
        height: win.h,
        zIndex: win.z,
        transform: `translate3d(${String(win.x)}px, ${String(win.y)}px, 0)`,
      }}
    >
      <MissingPartMessage role="group" reload={reload} />
    </section>
  );
}
