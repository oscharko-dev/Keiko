"use client";

import { useEffect } from "react";
import { useMemoryAllowed } from "./hooks/useMemoryAllowed";

/**
 * Reports whether memory is in force to the shell. It loads after the first page, so the memory
 * client stays out of the initial-page budget (Issue #1207); until it reports, MemoriaViva is hidden.
 */
export function MemoryAllowedProbe({
  onChange,
}: {
  readonly onChange: (allowed: boolean) => void;
}): null {
  const allowed = useMemoryAllowed();
  useEffect(() => {
    onChange(allowed);
  }, [allowed, onChange]);
  return null;
}
