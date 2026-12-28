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
              add("localKnowledge", showOverview === true ? POD_LIST_VIEW : undefined);
              if (showOverview === true && typeof window !== "undefined") {
                window.dispatchEvent(new Event(LOCAL_KNOWLEDGE_OVERVIEW_REQUESTED_EVENT));
              }
            },
          },
    [add],
  );
}
