"use client";

// A company certificate in model setup (FU-1224-06.15). The states are those of
// design-system/settings-models.html: nothing is trusted before the person has seen who issued the
// file, until when it is valid and for which address.

import { useEffect, useRef, useState, type ChangeEvent, type ReactNode } from "react";
import {
  checkGatewayCertificate,
  fetchGatewayCertificate,
  setupGateway,
  type GatewayCertificateCheck,
  type GatewayCertificateVerdict,
} from "@/lib/api";
import { useLocale } from "@/lib/i18n";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import type { WidgetMessageKey } from "@/lib/optional-widget-i18n";
import { Icons } from "../Icons";
import { InlineMessage } from "../widgets/shared/InlineMessage";
import { notifyGatewayConfigUpdated } from "../widgets/shared/gatewaySetupBus";

// The server refuses a larger file as well; a certificate chain is a few kilobytes.
const MAX_CERTIFICATE_BYTES = 40_000;

type Problem = Exclude<GatewayCertificateVerdict, "fits" | "already-trusted">;

const PROBLEM_KEYS: Readonly<Record<Problem, string>> = {
  "does-not-fit": "doesNotFit",
  "wrong-name": "wrongName",
  expired: "expired",
  unreachable: "unreachable",
  "too-large": "tooLarge",
  "private-key": "privateKey",
  "not-a-certificate": "notACertificate",
};

type Step =
  | { readonly kind: "offer" }
  | { readonly kind: "checking" }
  | { readonly kind: "checked"; readonly check: GatewayCertificateCheck }
  | { readonly kind: "failed"; readonly message: string };

type Translate = ReturnType<typeof useOptionalWidgetTranslate>;

function certificateKey(name: string): WidgetMessageKey {
  return `gatewaySetup.cert.${name}` as WidgetMessageKey;
}

async function base64Of(file: File): Promise<string> {
  let binary = "";
  for (const byte of new Uint8Array(await file.arrayBuffer())) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function checkFile(file: File, baseUrl: string): Promise<GatewayCertificateCheck> {
  if (file.size > MAX_CERTIFICATE_BYTES) return { verdict: "too-large" };
  return checkGatewayCertificate({
    ...(baseUrl === "" ? {} : { baseUrl }),
    certificate: await base64Of(file),
  });
}

function FileButton({
  label,
  primary,
  disabled,
  onFile,
}: Readonly<{
  label: string;
  primary: boolean;
  disabled: boolean;
  onFile: (file: File) => void;
}>): ReactNode {
  const input = useRef<HTMLInputElement>(null);
  function choose(event: ChangeEvent<HTMLInputElement>): void {
    const file = event.target.files?.[0];
    // Choosing the same file again must check it again.
    event.target.value = "";
    if (file !== undefined) onFile(file);
  }
  return (
    <>
      <button
        type="button"
        className={primary ? "gw-submit" : "gw-cancel"}
        disabled={disabled}
        onClick={(): void => input.current?.click()}
      >
        {label}
      </button>
      <input ref={input} type="file" accept=".pem,.crt,.cer,.der" hidden onChange={choose} />
    </>
  );
}

function ConfirmLines({ check }: Readonly<{ check: GatewayCertificateCheck }>): ReactNode {
  const t = useOptionalWidgetTranslate();
  const locale = useLocale();
  const first = check.certificates?.[0];
  return (
    <>
      <span>{t(certificateKey("issuer"), { issuer: first?.issuer ?? "" })}</span>
      <br />
      <span>
        {t(certificateKey("validTo"), {
          date: first === undefined ? "" : new Date(first.validTo).toLocaleDateString(locale),
        })}
      </span>
      <br />
      <span>{t(certificateKey("address"), { address: check.authority ?? "" })}</span>
      <br />
      <span>{t(certificateKey("scope"))}</span>
    </>
  );
}

interface PanelProps {
  readonly baseUrl: string;
  readonly disabled: boolean;
  /** Connects again, with the confirmed certificate when there is one. */
  readonly onConnect: (certificateId: string | undefined) => void;
}

interface CheckedProps extends Pick<PanelProps, "disabled" | "onConnect"> {
  readonly check: GatewayCertificateCheck;
  readonly another: ReactNode;
}

function connectButton(label: string, disabled: boolean, onClick: () => void): ReactNode {
  return (
    <button type="button" className="gw-submit" disabled={disabled} onClick={onClick}>
      {label}
    </button>
  );
}

function CheckedCertificate({ check, another, disabled, onConnect }: CheckedProps): ReactNode {
  const t = useOptionalWidgetTranslate();
  const { verdict } = check;
  if (verdict === "fits" || verdict === "already-trusted") {
    const fits = verdict === "fits";
    return (
      <InlineMessage
        tone="info"
        icon={<Icons.info size={18} />}
        announce
        title={t(certificateKey(fits ? "confirmTitle" : "alreadyTrusted.title"))}
        body={fits ? <ConfirmLines check={check} /> : t(certificateKey("alreadyTrusted.text"))}
        actions={
          <>
            {connectButton(t(certificateKey(fits ? "trust" : "connect")), disabled, () => {
              onConnect(check.certificateId);
            })}
            {fits ? another : null}
          </>
        }
      />
    );
  }
  const name = PROBLEM_KEYS[verdict];
  return (
    <InlineMessage
      tone="warn"
      icon={<Icons.alert size={18} />}
      announce
      title={t(certificateKey(`${name}.title`))}
      body={t(certificateKey(`${name}.text`))}
      actions={another}
    />
  );
}

function fileButton(
  t: Translate,
  step: Step,
  disabled: boolean,
  onFile: (file: File) => void,
): ReactNode {
  const offered = step.kind === "offer";
  const problem =
    step.kind === "failed" || (step.kind === "checked" && step.check.verdict !== "fits");
  return (
    <FileButton
      label={t(certificateKey(offered ? "add" : "another"))}
      primary={offered || problem}
      disabled={disabled}
      onFile={onFile}
    />
  );
}

/** Shown in place of the error when the gateway's certificate is not trusted. */
export function GatewayCertificatePanel({ baseUrl, disabled, onConnect }: PanelProps): ReactNode {
  const t = useOptionalWidgetTranslate();
  const [step, setStep] = useState<Step>({ kind: "offer" });
  // A changed address asks again.
  useEffect(() => {
    setStep({ kind: "offer" });
  }, [baseUrl]);

  async function check(file: File): Promise<void> {
    setStep({ kind: "checking" });
    try {
      setStep({ kind: "checked", check: await checkFile(file, baseUrl) });
    } catch (error) {
      setStep({ kind: "failed", message: error instanceof Error ? error.message : "" });
    }
  }

  const another = fileButton(t, step, disabled || step.kind === "checking", (file) => {
    void check(file);
  });
  if (step.kind === "checked") {
    return (
      <CheckedCertificate
        check={step.check}
        another={another}
        disabled={disabled}
        onConnect={onConnect}
      />
    );
  }
  if (step.kind === "failed") {
    return (
      <InlineMessage
        tone="warn"
        icon={<Icons.alert size={18} />}
        announce
        title={t(certificateKey("failed"))}
        body={step.message}
        actions={another}
      />
    );
  }
  return (
    <InlineMessage
      tone="danger"
      icon={<Icons.error size={18} />}
      announce="now"
      title={t(certificateKey("title"))}
      body={t(certificateKey(step.kind === "checking" ? "checking" : "text"))}
      actions={another}
    />
  );
}

type InUse = "none" | "added" | "removing" | "removed";

function useCertificateInUse(): { readonly state: InUse; readonly remove: () => Promise<void> } {
  const [state, setState] = useState<InUse>("none");
  useEffect(() => {
    let live = true;
    async function load(): Promise<void> {
      try {
        if ((await fetchGatewayCertificate()).added && live) setState("added");
      } catch {
        // Without an answer there is nothing to offer; the dialog works without this row.
      }
    }
    void load();
    return (): void => {
      live = false;
    };
  }, []);

  async function remove(): Promise<void> {
    setState("removing");
    try {
      await setupGateway({ preserveExisting: true, gatewayCertificate: null });
      notifyGatewayConfigUpdated();
      setState("removed");
    } catch {
      setState("added");
    }
  }

  return { state, remove };
}

/** Under Edit connection: says that a certificate is in use and lets the person remove it. */
export function GatewayCertificateInUse(): ReactNode {
  const t = useOptionalWidgetTranslate();
  const { state, remove } = useCertificateInUse();
  if (state === "none") return null;
  const removed = state === "removed";
  return (
    <InlineMessage
      tone="ok"
      icon={<Icons.check size={18} />}
      announce={removed}
      title={t(certificateKey(removed ? "removed" : "added"))}
      body={removed ? undefined : t(certificateKey("addedText"))}
      actions={
        removed ? undefined : (
          <button
            type="button"
            className="gw-cancel"
            disabled={state === "removing"}
            onClick={(): void => void remove()}
          >
            {t(certificateKey("remove"))}
          </button>
        )
      }
    />
  );
}
