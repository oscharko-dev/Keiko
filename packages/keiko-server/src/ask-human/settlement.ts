import { raceAbort } from "../abort-race.js";
import type { ProductAskHuman } from "./product.js";
import type { ScopedAskHumanRun } from "./store.js";

/** Watch the committed state, including a decision made before the observer was installed. */
export function waitForAskHumanSettlement(
  product: ProductAskHuman,
  window: ScopedAskHumanRun,
  requestId: string,
  signal: AbortSignal,
): Promise<void> {
  let off = (): void => undefined;
  const settled = new Promise<void>((resolve, reject) => {
    const check = (): void => {
      void Promise.all([
        product.store.readRequest(requestId),
        product.store.window(requestId),
      ]).then(([request, owner]) => {
        if (
          request?.surface !== window.surface ||
          request.runId !== window.runId ||
          owner?.surface !== window.surface ||
          owner.scopeId !== window.scopeId
        )
          reject(new Error("The awaiting request was lost."));
        else if (request.settlement !== undefined) resolve();
      }, reject);
    };
    off = product.observe(({ surface, scopeId }) => {
      if (surface === window.surface && scopeId === window.scopeId) check();
    });
    check();
  });
  return raceAbort(settled, signal).finally((): void => {
    off();
  });
}
