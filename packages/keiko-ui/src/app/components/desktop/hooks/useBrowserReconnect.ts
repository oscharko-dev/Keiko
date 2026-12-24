import { useEffect, useRef } from "react";
import { appSessionChangedAt } from "@/lib/app-session-state";
import { isBrowserSessionWait } from "@/lib/browser-session-wait";
import { useCodingAppSessionRedemptions } from "@/lib/coding-app-session-client";
import { requestGatewayModelCatalogRefresh } from "../widgets/shared/gatewaySetupBus";
import { gatewayModelsAwaitBrowser } from "./useChatSession";

/**
 * Once this window has a session again, a refused model list is read again and the calm refusal line
 * of a chat goes, so that a later refusal is a new notice.
 */
export function useBrowserReconnect(
  error: string | undefined,
  clear: (() => void) | undefined,
): void {
  const redemptions = useCodingAppSessionRedemptions();
  const shownAt = useRef(0);
  useEffect(() => {
    shownAt.current = performance.now();
  }, [error]);
  useEffect(() => {
    const changedAt = appSessionChangedAt();
    const refusedAt = gatewayModelsAwaitBrowser();
    if (refusedAt !== undefined && changedAt > refusedAt) requestGatewayModelCatalogRefresh();
    if (isBrowserSessionWait(error) && changedAt > shownAt.current) clear?.();
  }, [redemptions, error, clear]);
}
