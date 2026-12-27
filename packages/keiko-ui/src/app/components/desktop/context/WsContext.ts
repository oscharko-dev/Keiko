"use client";

import { createContext, useCallback, useContext, useEffect, useState } from "react";
import type { AppWindow } from "../windows/types";

type RegisterWorkbenchAttention = (message: string) => () => void;

export interface WsContextValue {
  readonly active: AppWindow | null;
  readonly winCount: number;
  readonly registerWorkbenchAttention?: RegisterWorkbenchAttention;
}

export const WsContext = createContext<WsContextValue>({
  active: null,
  winCount: 0,
});

export function useWorkbenchAttentionRegistry(): {
  readonly workbenchAttention: string | undefined;
  readonly registerWorkbenchAttention: RegisterWorkbenchAttention;
} {
  const [waiting, setWaiting] = useState<readonly { readonly message: string }[]>([]);
  const registerWorkbenchAttention = useCallback((message: string) => {
    const entry = { message };
    setWaiting((current) => [...current, entry]);
    return (): void => setWaiting((current) => current.filter((candidate) => candidate !== entry));
  }, []);
  return { workbenchAttention: waiting[0]?.message, registerWorkbenchAttention };
}

export function useReportWorkbenchAttention(waiting: boolean, message: string): void {
  const { registerWorkbenchAttention } = useContext(WsContext);
  useEffect(() => {
    if (waiting) return registerWorkbenchAttention?.(message);
    return undefined;
  }, [message, registerWorkbenchAttention, waiting]);
}
