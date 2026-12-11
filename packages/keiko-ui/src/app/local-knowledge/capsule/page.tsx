// Issue #198 — Server Component entry point for /local-knowledge/capsule.
// Static export (ADR-0011 D1): the selected capsule is addressed by the
// client-side `?capsuleId=` query, not by a dynamic path segment, so Next can
// emit this route as a normal static page under `output: "export"`. A direct visit from a browser
// without a session gets the desktop's browser connection flow before the detail mounts (#4673).

import type { ReactNode } from "react";

import { WorkspacePersistenceBoundary } from "@/app/components/desktop/WorkspacePersistenceBoundary";
import { CapsuleDetailPageBody } from "./capsule-detail-page-body";

export const metadata = {
  title: "Knowledge Pod Detail — Keiko",
};

export default function CapsuleDetailPage(): ReactNode {
  return (
    <WorkspacePersistenceBoundary>
      <CapsuleDetailPageBody />
    </WorkspacePersistenceBoundary>
  );
}
