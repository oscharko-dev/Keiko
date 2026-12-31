import { LazySupportReportButton } from "../LazySupportReportButton";
import { useState, type ReactNode } from "react";
import { useTranslate } from "@/lib/i18n";
import { StagePlaceholder } from "./StagePlaceholder";
import type { WindowStage } from "../hooks/useWindowStageEvidence";
import type { AppWindow } from "../windows/types";

// Named, not just styled. A window body chunk and the chat bind that follows it both render a
// "Loading…" placeholder, and while they were indistinguishable a stalled chunk, a stalled bind and a
// bound-but-empty body all presented as the same absent locator — which is what made the grounded-ask
// journey report a missing composer instead of the state it was actually stuck in.
//
// One factory for every lazy chunk. The chat, editor and files chunks behind the session hosts name
// their own stage on the diagnostic sink; the window registry's other lazy chunks share the generic
// `window chunk` stage, told apart by their per-mount sequence number rather than by kind (naming
// each of them is a follow-up, not a claim this file makes).
//
// A chunk request the browser loses never settles. On dev CI (run 35438847738) WebKit's network
// process crashed, every request in flight failed without an error event, and the Chat History
// window waited on "Loading…" for good: webpack and Turbopack both keep a pending chunk request, so
// no retry inside the page can request it again. A stalled chunk therefore says so and offers the
// reload that requests it fresh, and the workspace restores every window after it.
export function createWindowChunkFallback(
  stage: WindowStage,
  reload: () => void = reloadKeiko,
): () => ReactNode {
  function WindowChunkFallback(): ReactNode {
    const t = useTranslate();
    const [stalled, setStalled] = useState(false);
    return (
      <>
        <StagePlaceholder
          stage={stage}
          marker={{
            "data-window-chunk": stalled ? "stalled" : "loading",
          }} /* i18n-exempt: DOM state marker, never rendered */
          onStall={setStalled}
        >
          {t(stalled ? "window.chunkStalled" : "common.loading")}
        </StagePlaceholder>
        {stalled ? (
          <>
            <button type="button" className="lk-btn" onClick={reload}>
              {t("shell.error.reload")}
            </button>
            <LazySupportReportButton />
          </>
        ) : null}
      </>
    );
  }
  return WindowChunkFallback;
}

/**
 * Stands in for the window frame when its chunk is gone, most often because Keiko was updated while
 * the page was open. Every window needs the frame, so each one says so in its own place; the rail,
 * the header and the arrangement stay, and the reload brings the windows back. It must not load
 * anything itself: the rest of the old build is gone as well.
 */
export function MissingWindow({
  win,
  reload = reloadKeiko,
}: {
  readonly win: Pick<AppWindow, "id" | "x" | "y" | "w" | "h" | "z">;
  readonly reload?: (() => void) | undefined;
}): ReactNode {
  const t = useTranslate();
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
      <p className="lk-empty-title">{t("window.error.chunkTitle")}</p>
      <p className="lk-empty-body">{t("window.error.chunkBody")}</p>
      <button type="button" className="lk-btn" onClick={reload}>
        {t("shell.error.reload")}
      </button>
      <LazySupportReportButton />
    </section>
  );
}

function reloadKeiko(): void {
  window.location.reload();
}
