"use client";
import { createContext, useContext, useMemo, type ReactNode } from "react";
import { LOCAL_KNOWLEDGE_OVERVIEW_REQUESTED_EVENT } from "@/app/local-knowledge/connector-drag";
import type { WorkspaceApi } from "./hooks/useWorkspace.types";
import type { AppWindow } from "./windows/types";

/** Configuration that leaves the saved pod page, so the Knowledge Pods window shows its list. */
export const POD_LIST_VIEW: AppWindow["cfg"] = { openPodId: undefined };

/** Opens the central management windows behind the connector menu's "Manage" links. */
export interface ConnectorWindows {
  readonly manageServers: () => void;
  readonly managePods: (showOverview?: boolean) => void;
  readonly manageModels?: () => void;
}

const ConnectorWindowsContext = createContext<ConnectorWindows | undefined>(undefined);

export function ConnectorWindowsProvider({
  value,
  children,
}: {
  readonly value: ConnectorWindows | undefined;
  readonly children: ReactNode;
}): ReactNode {
  return (
    <ConnectorWindowsContext.Provider value={value}>{children}</ConnectorWindowsContext.Provider>
  );
}

export function useConnectorWindows(): ConnectorWindows | undefined {
  return useContext(ConnectorWindowsContext);
}

/** The Settings MCP tab and the Knowledge Pods window, opened through the workspace. */
export function useWorkspaceConnectorWindows(
  add: WorkspaceApi["add"] | undefined,
): ConnectorWindows | undefined {
  return useMemo(
    () =>
      add === undefined
        ? undefined
        : {
            manageModels: (): void => {
              add("settings", { initialTab: "models" });
            },
            manageServers: (): void => {
              add("settings", { initialTab: "mcp" });
            },
            managePods: (showOverview): void => {
              // The configuration decides the view even while the window's code is still loading; the
              // event makes a view that is already there read its list again.
              const id = add("localKnowledge", showOverview === true ? POD_LIST_VIEW : undefined);
              if (id === null) return;
              if (showOverview === true && typeof window !== "undefined") {
                window.dispatchEvent(new Event(LOCAL_KNOWLEDGE_OVERVIEW_REQUESTED_EVENT));
                // A lazy window has no overview listener yet. Move into its frame before the
                // closing Settings dialog can restore its opener. Respect a newer interaction.
                const origin = document.activeElement;
                window.requestAnimationFrame(() => {
                  const frame = document.querySelector<HTMLElement>(
                    `.window[data-top="true"][data-window-id="${CSS.escape(id)}"]`,
                  );
                  if (frame === null || frame.contains(document.activeElement)) return;
                  if (document.activeElement === origin || document.activeElement === document.body)
                    frame.focus({ preventScroll: true });
                });
              }
            },
          },
    [add],
  );
}
