"use client";

// Quality Intelligence export control (Issue #283, Epic #270 + #711).
// Local formats (CSV / JSON / spreadsheet-safe CSV / Markdown / plain-text) download a same-origin
// Blob — no credentials. Binary formats (PDF / ZIP bundle) are returned as base64 and decoded
// client-side. External TMS adapters run a dry-run preview ONLY (writes are disabled until a
// connector is configured). Accessible: labelled select, focus-visible controls, aria-live
// preview/error.

import { useCallback, useState } from "react";
import type { ReactNode } from "react";
import {
  exportQiRun,
  exportQiRunTraceability,
  type QiTraceabilityFormat,
} from "@/lib/quality-intelligence-api";
import { decodeBase64ArrayBuffer } from "@/lib/bytes";
import { useQiTranslate as useTranslate, type I18nTranslate } from "./qi-i18n";
import KeikoSelect from "../../KeikoSelect";
import { helpTarget } from "../../help/helpTarget";
import { formatError } from "./qiShared";

// Traceability adapters are served by a dedicated, matrix-driven route (Epic #734, Issue #740);
// they are surfaced here so the audit-ready requirement<->test matrix is reachable for a real user.
const TRACEABILITY_FORMATS: Readonly<Record<string, QiTraceabilityFormat>> = {
  "traceability-csv": "csv",
  "traceability-markdown": "markdown",
};

const ADAPTERS: ReadonlyArray<{ id: string; label: string; tms: boolean }> = [
  { id: "csv", label: "CSV", tms: false },
  { id: "json", label: "JSON", tms: false },
  { id: "spreadsheet-safe-csv", label: "Spreadsheet-safe CSV", tms: false },
  { id: "markdown", label: "Markdown", tms: false },
  { id: "plain-text", label: "Plain text", tms: false },
  { id: "pdf", label: "PDF", tms: false },
  { id: "zip-bundle", label: "ZIP bundle (all formats)", tms: false },
  { id: "traceability-csv", label: "Traceability matrix (CSV)", tms: false },
  { id: "traceability-markdown", label: "Traceability matrix (Markdown)", tms: false },
  { id: "jira-issues", label: "Jira (preview)", tms: true },
  { id: "qtest", label: "qTest (preview)", tms: true },
  { id: "xray", label: "Xray (preview)", tms: true },
  { id: "polarion", label: "Polarion (preview)", tms: true },
  { id: "quality-center", label: "Quality Center (preview)", tms: true },
];

const DOWNLOAD_URL_REVOKE_DELAY_MS = 250;

function triggerDownload(
  filename: string,
  contentType: string,
  body: string,
  encoding?: "base64",
): void {
  const data = encoding === "base64" ? decodeBase64ArrayBuffer(body) : body;
  const blob = new Blob([data], { type: contentType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  // Some browser engines cancel a programmatic Blob download when the object URL is revoked in the
  // same task as the synthetic click. Keep it alive briefly, then release it to avoid leaks.
  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, DOWNLOAD_URL_REVOKE_DELAY_MS);
}

export interface ExportBarProps {
  readonly runId: string;
  readonly exportImpl?: typeof exportQiRun;
  readonly traceabilityImpl?: typeof exportQiRunTraceability;
}

// --- runExport extraction (S3776): the traceability branch, the export branch, and the
// preview/error handling used to live inline in a single dense useCallback. Pulled out to a
// module-scope helper taking explicit params (not closures) so the branching is scored on its own,
// small function instead of inflating ExportBar's cognitive complexity. Mirrors the
// driftMessage/regeneratedMessage extraction convention already used in DriftPanel.tsx. ---

interface RunExportContext {
  readonly runId: string;
  readonly adapter: string;
  readonly isTms: boolean;
  readonly approvedOnly: boolean;
  readonly exportImpl: typeof exportQiRun;
  readonly traceabilityImpl: typeof exportQiRunTraceability;
  readonly t: I18nTranslate;
  readonly setPreview: (value: string) => void;
  readonly setDownloaded: (value: string) => void;
  // PR-review follow-up (Codex thread 3770357735): the server carries
  // omittedByQualityGate on every export response when the deliverable-quality gate drops
  // requested candidates from the artifact. Surface a count next to the download so an
  // all-candidate export cannot be silently treated as complete.
  readonly setOmittedCount: (value: number) => void;
}

async function runQiExport(ctx: RunExportContext): Promise<void> {
  const traceFormat = TRACEABILITY_FORMATS[ctx.adapter];
  if (traceFormat !== undefined) {
    // The matrix is plain text (no base64), served by the dedicated traceability route. The scope
    // notice above the picker renders for the traceability formats too, so the user-chosen
    // approvedOnly value MUST be forwarded — otherwise the download contradicts the promise the
    // notice makes, on a compliance-shaped artifact.
    const res = await ctx.traceabilityImpl(ctx.runId, traceFormat, {
      approvedOnly: ctx.approvedOnly,
    });
    // PR-review follow-up (Codex thread 3772030500): the traceability route also runs the
    // deliverability gate and can drop covering candidates from the matrix. Publish the
    // omission count in the same React commit as the download so an all-candidate
    // (approvedOnly=false) export cannot silently lose test links without a visible warning.
    ctx.setOmittedCount(res.omittedByQualityGate ?? 0);
    triggerDownload(res.filename, res.contentType, res.body);
    ctx.setDownloaded(res.filename);
    return;
  }
  // Pass the user-chosen approvedOnly value. TMS adapters force approvedOnly server-side
  // regardless of this value.
  const res = await ctx.exportImpl(ctx.runId, ctx.adapter, {
    dryRun: ctx.isTms,
    approvedOnly: ctx.approvedOnly,
  });
  if (res.dryRun) {
    // "test case(s)", not the internal term "candidates" — the suite-wide object name
    // (uiux-fix F047 C388: ExportBar said "candidates", hub "cases", launcher "test cases").
    ctx.setPreview(
      `${ctx.t("qi.export.previewSummary", {
        count: res.candidateCount,
        bytes: res.byteLen,
      })}\n\n${res.preview}`,
    );
    ctx.setOmittedCount(res.omittedByQualityGate ?? 0);
    return;
  }
  // PR-review follow-up (Codex thread 3771387243): publish the omission count BEFORE the
  // download so the operator sees the alert in the same React commit the "downloaded"
  // message appears in, not after the browser has already saved the partial artifact.
  ctx.setOmittedCount(res.omittedByQualityGate ?? 0);
  // Binary formats (PDF / ZIP) arrive base64-encoded; forward the encoding so the Blob is built
  // from the DECODED bytes, not the base64 text. Omitting it corrupts the downloaded file.
  triggerDownload(res.filename, res.contentType, res.body, res.encoding);
  ctx.setDownloaded(res.filename);
}

// Nested ternary (busy -> isTms -> label) extracted to a named predicate-style helper.
function exportActionLabel(busy: boolean, isTms: boolean, t: I18nTranslate): string {
  if (busy) return t("qi.export.exporting");
  return isTms ? t("qi.export.preview") : t("qi.export.download");
}

// Nested ternary (downloaded -> preview -> "") extracted to a named helper.
function exportStatusMessage(
  downloaded: string | null,
  preview: string | null,
  t: I18nTranslate,
): string {
  if (downloaded !== null) return t("qi.export.downloaded", { filename: downloaded });
  if (preview !== null) return t("qi.export.previewReady");
  return "";
}

// Scope notice: always present for non-TMS adapters so users understand what they are about to
// download (AC3 governance visibility).
function ExportScopeNotice({
  isTms,
  approvedOnly,
  t,
}: {
  readonly isTms: boolean;
  readonly approvedOnly: boolean;
  readonly t: I18nTranslate;
}): ReactNode {
  if (isTms) return null;
  return (
    <p className="qi-export-hint" role="note" data-testid="qi-export-scope-notice">
      {approvedOnly ? t("qi.export.scopeApproved") : t("qi.export.scopeAll")}
    </p>
  );
}

// Issue #282 A11y-3 / AC3: "Approved only" scope control. Hidden for TMS adapters (TMS forces
// approvedOnly server-side; the server owns that decision — showing a checkbox that appears to
// control it would be misleading). Default checked keeps ordinary downloads aligned with the
// review gate.
function ApprovedOnlyToggle({
  isTms,
  approvedOnly,
  busy,
  onChange,
  t,
}: {
  readonly isTms: boolean;
  readonly approvedOnly: boolean;
  readonly busy: boolean;
  readonly onChange: (checked: boolean) => void;
  readonly t: I18nTranslate;
}): ReactNode {
  if (isTms) return null;
  return (
    <label className="qi-export-approved-label" {...helpTarget("qi.export.approvedOnly")}>
      <input
        type="checkbox"
        className="qi-checkbox"
        checked={approvedOnly}
        disabled={busy}
        onChange={(e) => {
          onChange(e.target.checked);
        }}
        data-testid="qi-export-approved-only"
      />
      <span>{t("qi.export.approvedOnly")}</span>
    </label>
  );
}

// Issue #723 AC2 a11y: when a TMS (preview-only) adapter such as Quality Center is selected, this
// note is associated with the format picker (via aria-describedby on ExportBar's KeikoSelect) so
// forms-mode screen-reader users hear the disabled/preview state on the control itself, not only
// when reading sequentially. Omitted for local formats, which keeps the reference from dangling.
function ConnectorHint({
  isTms,
  selectedId,
  t,
}: {
  readonly isTms: boolean;
  readonly selectedId: string | undefined;
  readonly t: I18nTranslate;
}): ReactNode {
  if (!isTms) return null;
  return (
    <p
      id="qi-export-connector-hint"
      className="qi-export-hint"
      role="note"
      data-testid="qi-export-connector-hint"
    >
      {selectedId === "quality-center"
        ? t("qi.export.qualityCenterPreviewOnly")
        : t("qi.export.externalPreviewOnly")}
    </p>
  );
}

// Downloaded confirmation / preview text / error message — the mutually-exclusive result regions
// rendered below the controls.
function ExportResultRegions({
  downloaded,
  preview,
  error,
  omittedCount,
  t,
}: {
  readonly downloaded: string | null;
  readonly preview: string | null;
  readonly error: string | null;
  readonly omittedCount: number;
  readonly t: I18nTranslate;
}): ReactNode {
  return (
    <>
      {downloaded !== null ? (
        <p className="qi-export-success" data-testid="qi-export-success">
          {t("qi.export.downloaded", { filename: downloaded })}
        </p>
      ) : null}
      {omittedCount > 0 ? (
        <p className="lk-alert" role="alert" data-testid="qi-export-omitted">
          {t("qi.export.omittedByQualityGate", { count: omittedCount })}
        </p>
      ) : null}
      {preview !== null ? (
        // tabIndex makes the scrollable preview keyboard-reachable (max-height + overflow:auto cut
        // off longer previews with no way to scroll them by keyboard — uiux-fix F047 C269, WCAG
        // 2.1.1 / axe scrollable-region-focusable); the surrounding <section aria-label> names
        // the region for assistive tech (Sonar S6819: prefer <section> over role="region").
        /* eslint-disable jsx-a11y/no-noninteractive-tabindex -- scrollable preview region must be keyboard-focusable (axe scrollable-region-focusable) */
        <section aria-label={t("qi.export.previewAria")}>
          <pre className="qi-export-preview" tabIndex={0} data-testid="qi-export-preview">
            {preview}
          </pre>
        </section>
      ) : /* eslint-enable jsx-a11y/no-noninteractive-tabindex */
      null}
      {error !== null ? (
        <p className="lk-alert" role="alert" data-testid="qi-export-error">
          {error}
        </p>
      ) : null}
    </>
  );
}

export function ExportBar({
  runId,
  exportImpl = exportQiRun,
  traceabilityImpl = exportQiRunTraceability,
}: ExportBarProps): ReactNode {
  const t = useTranslate();
  const [adapter, setAdapter] = useState("csv");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [downloaded, setDownloaded] = useState<string | null>(null);
  // PR-review follow-up (Codex thread 3770357735): count of candidates the deliverable-quality
  // gate dropped from the artifact — shown as an inline alert so an all-candidate export with a
  // partial payload cannot be silently accepted as complete.
  const [omittedCount, setOmittedCount] = useState(0);
  // Deliverable-safe default: local downloads start with the same reviewed scope that external TMS
  // adapters enforce server-side. Users can still opt into a local diagnostic all-candidate export.
  const [approvedOnly, setApprovedOnly] = useState(true);
  const selected = ADAPTERS.find((a) => a.id === adapter);
  const isTms = selected?.tms ?? false;

  const runExport = useCallback(async (): Promise<void> => {
    await runQiExport({
      runId,
      adapter,
      isTms,
      approvedOnly,
      exportImpl,
      traceabilityImpl,
      t,
      setPreview,
      setDownloaded,
      setOmittedCount,
    });
  }, [runId, adapter, isTms, approvedOnly, exportImpl, traceabilityImpl, t]);

  const handleExport = useCallback(async (): Promise<void> => {
    setBusy(true);
    setError(null);
    setPreview(null);
    setDownloaded(null);
    setOmittedCount(0);
    try {
      await runExport();
    } catch (err) {
      setError(formatError(err));
    } finally {
      setBusy(false);
    }
  }, [runExport]);

  return (
    <div className="qi-export" data-testid="qi-export-bar">
      <div className="qi-export-head">
        <div className="qi-export-copy">
          <p className="qi-export-title" {...helpTarget("qi.export.title")}>
            {t("qi.export.title")}
          </p>
          <ExportScopeNotice isTms={isTms} approvedOnly={approvedOnly} t={t} />
        </div>
        <ApprovedOnlyToggle
          isTms={isTms}
          approvedOnly={approvedOnly}
          busy={busy}
          onChange={(next) => {
            setApprovedOnly(next);
            // PR-review follow-up (Codex thread 3772192299): omittedCount belongs to the export
            // whose scope produced it. If the operator toggles the scope after seeing the alert
            // for an all-candidate export, the count no longer describes the currently-selected
            // scope. Clear it (and the sibling result state) alongside the scope change to match
            // the reset the adapter-change handler already performs.
            setOmittedCount(0);
            setDownloaded(null);
            setPreview(null);
            setError(null);
          }}
          t={t}
        />
      </div>
      <div className="qi-export-controls">
        <div className="qi-field qi-export-format">
          <span className="qi-field-label">{t("qi.export.format")}</span>
          <KeikoSelect
            triggerClassName="qi-select"
            value={adapter}
            ariaLabel={t("qi.export.title")}
            disabled={busy}
            // Issue #723 AC2 a11y: when a TMS (preview-only) adapter such as Quality Center is
            // selected, associate the "preview only — configure a connector" note with the picker so
            // forms-mode screen-reader users hear the disabled/preview state on the control itself,
            // not only when reading sequentially. Omitted for local formats (no such note renders),
            // which keeps the reference from ever dangling.
            ariaDescribedBy={isTms ? "qi-export-connector-hint" : undefined}
            menuTitle={t("qi.export.title")}
            sections={[
              {
                options: ADAPTERS.map((adapterOption) => ({
                  value: adapterOption.id,
                  label: adapterOption.label,
                })),
              },
            ]}
            onValueChange={(next) => {
              setAdapter(next);
              setPreview(null);
              setError(null);
              setDownloaded(null);
              setOmittedCount(0);
            }}
          />
        </div>
        <button
          type="button"
          className="qi-btn qi-btn-primary qi-export-action"
          {...helpTarget("qi.export.download")}
          disabled={busy}
          onClick={() => {
            void handleExport();
          }}
        >
          {/* Explicit busy label — a 40-candidate PDF/ZIP export takes a noticeable moment, and the
              neighbouring DriftPanel/RunLauncher both signal busy (uiux-fix F047 C155). */}
          {exportActionLabel(busy, isTms, t)}
        </button>
      </div>
      {/* Persistent live region (uiux-fix F047 C155): exists before any result arrives so screen
          readers reliably announce the download confirmation / preview readiness — a role="status"
          element inserted together with its content is often skipped. The visible confirmation and
          preview below stay conditional and are no longer live regions themselves. */}
      <p className="sr-only" role="status" aria-live="polite">
        {exportStatusMessage(downloaded, preview, t)}
      </p>
      <ConnectorHint isTms={isTms} selectedId={selected?.id} t={t} />
      <ExportResultRegions
        downloaded={downloaded}
        preview={preview}
        error={error}
        omittedCount={omittedCount}
        t={t}
      />
    </div>
  );
}
