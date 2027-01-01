"use client";

import { useOptionalWidgetTranslate, type WidgetMessageKey } from "@/lib/optional-widget-i18n";

import { useId, type ReactNode, type Ref } from "react";
import type { VoicePersona } from "@oscharko-dev/keiko-contracts";
import { COMPOSER_ICON_CLASS } from "./composer/composerClasses";

// Display label per persona, for every surface that offers one. Content-free: the label describes the
// product persona the user picks, never an underlying voice id (which the server resolves and the
// browser never sees).
export const PERSONA_KEYS = {
  male: "voiceDialog.ui.personaMale",
  female: "voiceDialog.ui.personaFemale",
  neutral: "voiceDialog.ui.personaNeutral",
} as const satisfies Record<VoicePersona, WidgetMessageKey>;

// Decorative Keiko logo for the dialogue switch; `aria-hidden` so the accessible name comes from the
// switch's `aria-label`.
function KeikoLogoGlyph(): ReactNode {
  return (
    // eslint-disable-next-line @next/next/no-img-element -- this matches the header logo treatment and keeps the icon unwrapped inside the fixed-size button.
    <img src="/keiko-logo.svg" alt="" width={34} height={34} aria-hidden="true" decoding="async" />
  );
}

interface VoiceDialogModeSwitchProps {
  readonly active: boolean;
  readonly onToggle: () => void;
  readonly disabled?: boolean | undefined;
  readonly compact?: boolean | undefined;
  readonly buttonRef?: Ref<HTMLButtonElement> | undefined;
}

export function VoiceDialogModeSwitch({
  active,
  onToggle,
  disabled = false,
  compact = false,
  buttonRef,
}: VoiceDialogModeSwitchProps): ReactNode {
  const label = useOptionalWidgetTranslate()("voiceDialog.ui.mode");
  // role="switch" + aria-checked mirrors the shared Toggle but carries the Keiko logo and tooltip,
  // so screen-reader users hear an on/off control with a stable accessible name (AC4).
  return (
    <button
      type="button"
      ref={buttonRef}
      role="switch"
      aria-checked={active}
      aria-label={label}
      data-tip={label}
      data-active={active ? "true" : "false"}
      disabled={disabled}
      className={`${COMPOSER_ICON_CLASS} cmp-voice cmp-voice-dialog-logo ui-tip${compact ? " cmp-mode-compact" : ""}`}
      onClick={onToggle}
    >
      <KeikoLogoGlyph />
    </button>
  );
}

/** Chat announces only the headline left after speech activity has settled. */
export function VoiceDialogAnnouncement({ headline }: { readonly headline: string }): ReactNode {
  return (
    <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
      {headline}
    </span>
  );
}

// GEN-UI-A11Y-013 (WCAG 4.1.2) — the Interrupt (barge-in) buttons are inert until the assistant
// holds the floor. They use `aria-disabled` (NOT the native `disabled` attribute) with an onClick
// guard so the control keeps keyboard focus and screen-reader discoverability while unavailable — a
// native `disabled` would blur the just-focused control and hide it from AT — mirroring the
// composer's focusable-but-inert send button and VoiceDictation's busy mic. Each button references a
// sr-only hint naming the availability condition, so a
// screen-reader user hears WHY the control is currently unavailable.
export interface VoiceDialogInterruptButtonProps {
  readonly iconOnly?: boolean | undefined;
  readonly canInterrupt: boolean;
  readonly onInterrupt: () => void;
}

export function VoiceDialogInterruptButton({
  iconOnly = false,
  canInterrupt,
  onInterrupt,
}: VoiceDialogInterruptButtonProps): ReactNode {
  const t = useOptionalWidgetTranslate();
  // Each open chat owns a distinct accessible description.
  const hintId = useId();
  return (
    <button
      type="button"
      className={iconOnly ? `${COMPOSER_ICON_CLASS} ui-tip` : "cmp-voice-btn"}
      data-tip={t("voiceDialog.interrupt.action")}
      aria-label={t("voiceDialog.interrupt.ariaLabel")}
      // GEN-UI-A11Y-013: aria-disabled + guarded onClick keep the control focusable and its
      // availability condition audible; the native `disabled` would blur and hide it.
      aria-disabled={!canInterrupt}
      aria-describedby={hintId}
      onClick={() => {
        if (!canInterrupt) return;
        onInterrupt();
      }}
    >
      {iconOnly ? (
        <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
          <rect x="4" y="4" width="10" height="10" rx="2" fill="currentColor" />
        </svg>
      ) : (
        t("voiceDialog.interrupt.action")
      )}
      {/* No inline space here: aria-label already names the button, so this sr-only hint is
          read separately via aria-describedby, not concatenated with the visible label text —
          no space is ever implied (S6772). */}
      <span id={hintId} className="sr-only">
        {t("voiceDialog.interrupt.unavailableHint")}
      </span>
    </button>
  );
}
