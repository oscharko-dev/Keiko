"use client";

import { createContext, useCallback, useContext, useEffect, useState } from "react";
import type { AppWindow } from "../windows/types";

interface WaitingWorkbench {
  readonly message: string;
  readonly id: string | undefined;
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
  readonly waitingWorkbenchId: string | undefined;
  readonly workbenchAttention: string | undefined;
  readonly registerWorkbenchAttention: RegisterWorkbenchAttention;
} {
  const [waiting, setWaiting] = useState<readonly WaitingWorkbench[]>([]);
  const registerWorkbenchAttention = useCallback((message: string, id?: string) => {
    const entry = { message, id };
    setWaiting((current) => [...current, entry]);
    return (): void => setWaiting((current) => current.filter((candidate) => candidate !== entry));
  }, []);
  const targets = waiting.filter((entry) => entry.id !== undefined);
  const current = targets.findIndex((entry) => entry.id === activeId);
  const next = targets[current + 1] ?? targets[0];
  return {
    workbenchAttention: next?.message ?? waiting[0]?.message,
    waitingWorkbenchId: next?.id,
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
