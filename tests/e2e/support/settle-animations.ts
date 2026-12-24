import type { Locator } from "@playwright/test";

/**
 * Waits until nothing under the element moves any more, so a picture and an accessibility
 * measurement see one settled frame.
 *
 * It reads the state of each animation frame by frame and never waits for `Animation.finished`:
 * Chromium leaves that promise open for some colour transitions that have long ended (seen after a
 * theme change on the Coding Workbench, `playState` "finished" eight seconds past a 120 ms
 * transition), and a capture that waited for it hung until the test timeout. An animation without an
 * end, such as the source label of a Chat grounded on a Git change, is held at its first frame.
 */
export async function settleAnimations(target: Locator): Promise<void> {
  await target.evaluate(async (element) => {
    const moving = (animation: Animation): boolean => {
      if (animation.effect?.getComputedTiming().endTime === Infinity) {
        if (animation.playState === "paused") return animation.pending;
        animation.pause();
        animation.currentTime = 0;
        return true;
      }
      return animation.pending || animation.playState === "running";
    };
    while (element.getAnimations({ subtree: true }).filter(moving).length > 0) {
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          resolve();
        });
      });
    }
  });
}
