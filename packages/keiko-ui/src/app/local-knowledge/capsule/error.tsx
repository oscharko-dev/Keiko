"use client";

// F4 — /local-knowledge/capsule had no error.tsx and no boundary anywhere above CapsuleDetail:
// `<Suspense>` (in capsule-detail-page-body.tsx) only covers the loading fallback, not a thrown
// render error, so an unvalidated persisted job timestamp reaching `.toISOString()` took the
// whole page to a full white page. The read-boundary fix (JobRow's safe date formatting) closes
// that specific cause; this Next.js App Router error boundary is the route-level safety net for
// any OTHER render-time throw in this tree, mirroring the fallback idiom already used by
// WindowBodyBoundary.

import { Button } from "@/app/components/desktop/widgets/shared/Button";
import { InlineMessage } from "@/app/components/desktop/widgets/shared/InlineMessage";
import { useEffect, type ReactNode } from "react";
import { useLocalKnowledgeTranslate as useTranslate } from "../local-knowledge-i18n";
import { PodGlyphs } from "../pod-glyphs";
import { clientErrorSummary, correlationIdOf } from "@/lib/client-error-summary";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";

const { alert: AlertGlyph } = PodGlyphs;

export default function CapsuleDetailRouteError({
  error,
  reset,
}: {
  readonly error: Error & { digest?: string };
  readonly reset: () => void;
}): ReactNode {
  const t = useTranslate();

  useEffect(() => {
    // Same observable-not-silent idiom as WindowBodyBoundary/AppShellBoundary: the crash must
    // stay diagnosable from the console even though the UI only shows the recovery surface.
    reportClientDiagnostic(
      `[keiko] local-knowledge capsule route crashed: ${clientErrorSummary(error)}`,
      { correlationId: correlationIdOf(error) },
    );
  }, [error]);

  return (
    <main className="lk-page">
      <InlineMessage
        role="alert"
        tone="danger"
        data-route-crashed="local-knowledge-capsule"
        title={t("localKnowledge.detail.routeError.title")}
        body={t("localKnowledge.detail.routeError.body")}
        icon={<AlertGlyph size={16} />}
        actions={
          <Button type="button" variant="ghost" onClick={reset}>
            {t("localKnowledge.detail.routeError.retry")}
          </Button>
        }
      />
    </main>
  );
}
