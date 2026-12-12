"use client";

import type { ReactNode } from "react";
import { AppShell } from "./AppShell";
import { PairedBrowserBoundary } from "./PairedBrowserBoundary";

export function KeikoDesktop(): ReactNode {
  return (
    <PairedBrowserBoundary>
      <AppShell />
    </PairedBrowserBoundary>
  );
}
