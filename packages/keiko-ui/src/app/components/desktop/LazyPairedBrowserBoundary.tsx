"use client";

import type { ReactNode } from "react";
import dynamic from "next/dynamic";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { AppBootPlaceholder } from "./AppBootPlaceholder";
import { SurfaceUnavailable } from "./ConnectionNoticeUnavailable";

// The standalone pages load the paired-browser boundary on demand. Imported eagerly by them as well
// as by the desktop, it became a chunk shared across routes, which moved desktop modules out of the
// desktop's own initial chunk and grew its first load (first-load budget, #4673).
const Boundary = dynamic(
  () =>
    import("./PairedBrowserBoundary")
      .then((module) => module.PairedBrowserBoundary)
      .catch((error: unknown) => {
        reportClientDiagnostic("Paired browser boundary could not be loaded.", {
          kind: "other",
          errorKind: "unavailable",
          errorEvidence: clientErrorEvidence(error),
        });
        return SurfaceUnavailable;
      }),
  { ssr: false, loading: () => <AppBootPlaceholder /> },
);

/** The paired-browser entry of a standalone page: the desktop's boundary, loaded on demand. */
export function LazyPairedBrowserBoundary({
  children,
}: {
  readonly children: ReactNode;
}): ReactNode {
  return <Boundary>{children}</Boundary>;
}
