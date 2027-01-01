"use client";

import { createContext, useCallback, useContext, useEffect, useState } from "react";
import type { AppWindow } from "../windows/types";

export interface WorkbenchAttention {
  readonly message: string;
  readonly windowId: string | undefined;
}

type RegisterWorkbenchAttention = (message: string, id?: string) => () => void;

export interface WsContextValue {
  readonly active: AppWindow | null;
  readonly winCount: number;
  readonly registerWorkbenchAttention?: RegisterWorkbenchAttention;
}

export const WsContext = createContext<WsContextValue>({
  active: null,
  winCount: 0,
});

export function useWorkbenchAttentionRegistry(activeId?: string): {
  readonly waitingWorkbenches: readonly WorkbenchAttention[];
  readonly waitingWorkbenchId: string | undefined;
  readonly workbenchAttention: string | undefined;
  readonly registerWorkbenchAttention: RegisterWorkbenchAttention;
} {
  const [waiting, setWaiting] = useState<readonly WorkbenchAttention[]>([]);
  const registerWorkbenchAttention = useCallback((message: string, id?: string) => {
    const entry = { message, windowId: id };
    setWaiting((current) => [...current, entry]);
    return (): void => setWaiting((current) => current.filter((candidate) => candidate !== entry));
  }, []);
  const targets = waiting.filter((entry) => entry.windowId !== undefined);
  const current = targets.findIndex((entry) => entry.windowId === activeId);
  const next = targets[current + 1] ?? targets[0];
  return {
    workbenchAttention: next?.message ?? waiting[0]?.message,
    waitingWorkbenches: waiting,
    waitingWorkbenchId: next?.windowId,
    registerWorkbenchAttention,
  };
}

export function useReportWorkbenchAttention(waiting: boolean, message: string, id?: string): void {
  const { registerWorkbenchAttention } = useContext(WsContext);
  useEffect(() => {
    if (waiting) return registerWorkbenchAttention?.(message, id);
    return undefined;
  }, [id, message, registerWorkbenchAttention, waiting]);
}
