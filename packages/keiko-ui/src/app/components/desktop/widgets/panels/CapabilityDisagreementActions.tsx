"use client";

// Settings → Models: apply only the observations the person confirmed on this report.
import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { ReactNode } from "react";
import { applyGatewayVerifiedCapabilities, type VerifiedGatewayCapabilityFields } from "@/lib/api";
import { useLocale } from "@/lib/i18n";
import type { GatewayReadinessReport, ModelCapability } from "@/lib/types";
import { useDialogTabTrap } from "../../hooks/useDialogTabTrap";
import { Button } from "../shared/Button";
import editorStyles from "./EditorSettingsPanel.module.css";
import styles from "./ModelSettings.module.css";
import { readinessErrorMessage } from "./modelReadiness";
import { useSettingsTranslate as useTranslate, type I18nTranslate } from "./settings-i18n";

type ObservableCapabilityField = keyof VerifiedGatewayCapabilityFields;

interface CapabilityDisagreement {
  readonly field: ObservableCapabilityField;
  readonly configured: boolean | number;
  readonly observed: boolean | number;
}

const BOOLEAN_CAPABILITY_PROBES = [
  ["streaming", "streaming"],
  ["toolCalling", "tool_calling"],
  ["structuredOutput", "json_schema"],
  ["supportsImageInput", "image_input"],
  ["supportsDocumentInput", "document_input"],
] as const satisfies readonly (readonly [
  Exclude<ObservableCapabilityField, "contextWindow">,
  string,
])[];

function observedProbeValue(
  report: GatewayReadinessReport,
  probeName: string,
): boolean | undefined {
  const probe = report.probes.find((candidate) => candidate.name === probeName);
  if (probe?.status === "passed") return true;
  return probe?.capabilityObservation;
}

function capabilityDisagreements(
  model: ModelCapability,
  report: GatewayReadinessReport,
): readonly CapabilityDisagreement[] {
  const disagreements: CapabilityDisagreement[] = [];
  for (const [field, probe] of BOOLEAN_CAPABILITY_PROBES) {
    const observed = observedProbeValue(report, probe);
    const configured = model[field];
    if (observed !== undefined && configured !== observed) {
      disagreements.push({ field, configured, observed });
    }
  }
  // The long-context probe proves a lower bound: offer it only when it RAISES the stored window.
  // A gateway that declares no token limits leaves the 4,096 setup placeholder in place, and the
  // Coding Workbench refuses any model under 32,000 (customer report on 1.1.0).
  const testedContextTokens = report.verifiedCapabilities.testedContextTokens;
  if (testedContextTokens !== undefined && testedContextTokens > model.contextWindow) {
    disagreements.push({
      field: "contextWindow",
      configured: model.contextWindow,
      observed: testedContextTokens,
    });
  }
  return disagreements;
}

function capabilityFieldLabel(field: ObservableCapabilityField, t: I18nTranslate): string {
  if (field === "contextWindow") return t("settings.models.capabilityContextWindow");
  if (field === "toolCalling") return t("settings.models.capabilityTools");
  if (field === "structuredOutput") return t("settings.models.capabilityJson");
  if (field === "supportsImageInput") return t("settings.models.capabilityImage");
  if (field === "supportsDocumentInput") return t("settings.models.capabilityPdf");
  return t("settings.models.capabilityStreaming");
}

// Numbers follow the UI language, never the host's default locale (#4068: a de-DE Windows host
// rendered "4.096" inside English copy).
function displayCapabilityValue(value: boolean | number, t: I18nTranslate, locale: string): string {
  if (typeof value === "number") return new Intl.NumberFormat(locale).format(value);
  return value ? t("settings.models.yes") : t("settings.models.no");
}

function CapabilityApplyConfirmDialog({
  onAccept,
  onDecline,
}: {
  readonly onAccept: () => void;
  readonly onDecline: () => void;
}): ReactNode {
  const t = useTranslate();
  const dialogRef = useRef<HTMLDivElement>(null);
  const decline = useEffectEvent(onDecline);
  useDialogTabTrap(dialogRef);
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    dialogRef.current?.focus();
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === "Escape") decline();
    };
    document.addEventListener("keydown", onKeyDown);
    return (): void => {
      document.removeEventListener("keydown", onKeyDown);
      if (opener?.isConnected === true) opener.focus();
    };
  }, []);
  return (
    <div className={editorStyles.confirmBackdrop}>
      <div
        ref={dialogRef}
        className={editorStyles.confirmDialog}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="capability-apply-confirm-title"
        aria-describedby="capability-apply-confirm-body"
        tabIndex={-1}
      >
        <h4 className={editorStyles.confirmTitle} id="capability-apply-confirm-title">
          {t("settings.models.applyVerifiedConfirmTitle")}
        </h4>
        <p className={editorStyles.confirmBody} id="capability-apply-confirm-body">
          {t("settings.models.applyVerifiedConfirm")}
        </p>
        <div className={editorStyles.confirmActions}>
          <Button onClick={onDecline}>{t("settings.models.applyVerifiedDecline")}</Button>
          <Button variant="primary" onClick={onAccept}>
            {t("settings.models.applyVerifiedAccept")}
          </Button>
        </div>
      </div>
    </div>
  );
}

function useApplyVerifiedCapabilities(
  model: ModelCapability,
  disagreements: readonly CapabilityDisagreement[],
  observedGeneration: number,
  onApplied: (model: ModelCapability, observedGeneration: number) => void,
): {
  readonly applying: boolean;
  readonly applyError: string | undefined;
  readonly apply: () => Promise<void>;
} {
  const t = useTranslate();
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | undefined>();
  const apply = async (): Promise<void> => {
    setApplying(true);
    setApplyError(undefined);
    try {
      const fields = Object.fromEntries(
        disagreements.map(({ field, observed }) => [field, observed]),
      ) as VerifiedGatewayCapabilityFields;
      const response = await applyGatewayVerifiedCapabilities(model.id, fields);
      onApplied(response.model, observedGeneration);
    } catch (error) {
      setApplyError(readinessErrorMessage(error, t));
    } finally {
      setApplying(false);
    }
  };
  return { applying, applyError, apply };
}

function DisagreementLines({
  disagreements,
}: {
  readonly disagreements: readonly CapabilityDisagreement[];
}): ReactNode {
  const t = useTranslate();
  const locale = useLocale();
  return disagreements.map(({ field, configured, observed }) => (
    <div className={styles.cmpModelNoteLine} key={field}>
      {t("settings.models.capabilityDifference", {
        field: capabilityFieldLabel(field, t),
        configured: displayCapabilityValue(configured, t, locale),
        observed: displayCapabilityValue(observed, t, locale),
      })}
    </div>
  ));
}

export function CapabilityDisagreementActions({
  model,
  report,
  observedGeneration,
  onApplied,
}: {
  readonly model: ModelCapability;
  readonly report: GatewayReadinessReport;
  readonly observedGeneration: number;
  readonly onApplied: (model: ModelCapability, observedGeneration: number) => void;
}): ReactNode {
  const t = useTranslate();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const disagreements = capabilityDisagreements(model, report);
  const { applying, applyError, apply } = useApplyVerifiedCapabilities(
    model,
    disagreements,
    observedGeneration,
    onApplied,
  );
  if (disagreements.length === 0) return null;
  return (
    <div className={styles.cmpModelNote} data-testid="capability-disagreements">
      <div>{t("settings.models.capabilityDisagreement")}</div>
      <DisagreementLines disagreements={disagreements} />
      <div>
        <Button size="sm" disabled={applying} onClick={() => setConfirmOpen(true)}>
          {applying
            ? t("settings.models.applyingVerified")
            : t("settings.models.applyVerifiedValues")}
        </Button>
      </div>
      {applyError === undefined ? null : (
        <div role="alert">
          {t("settings.models.applyVerifiedFailed")} {applyError}
        </div>
      )}
      {confirmOpen ? (
        <CapabilityApplyConfirmDialog
          onAccept={() => {
            setConfirmOpen(false);
            void apply();
          }}
          onDecline={() => setConfirmOpen(false)}
        />
      ) : null}
    </div>
  );
}
