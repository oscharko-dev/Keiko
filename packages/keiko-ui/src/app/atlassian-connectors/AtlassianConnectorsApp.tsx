// Issue #2245 (Epic #2238) — standalone client mount for the Atlassian connector surfaces.
//
// The connector management surface renders on its own route so it is reachable for the focused
// connector-setup smoke without the full desktop shell. The route's layout provides the locale; this
// mount binds the default same-origin BFF client. A direct visit from a browser without a session
// gets the desktop's browser connection flow before the panel mounts (#4673).

"use client";

import type { ReactNode } from "react";
import { AtlassianConnectorsPanel } from "@/app/components/desktop/widgets/connectors/AtlassianConnectorsPanel";
import { LazyPairedBrowserBoundary } from "@/app/components/desktop/LazyPairedBrowserBoundary";

export default function AtlassianConnectorsApp(): ReactNode {
  return (
    <LazyPairedBrowserBoundary>
      <main style={{ height: "100vh" }}>
        <AtlassianConnectorsPanel />
      </main>
    </LazyPairedBrowserBoundary>
  );
}
