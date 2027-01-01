"use client";

import { ConnectorMessage } from "./ConnectorMessage";
import { Button } from "../shared/Button";

import {
  useOptionalWidgetTranslate as useTranslate,
  type WidgetMessageKey as MessageKey,
} from "@/lib/optional-widget-i18n";
// Issue #2245 (Epic #2238, ADR-0128 D2/D3) — the add-connector flow with a WRITE-ONLY token field.
//
// Security-critical (AC): the API token is held only in transient component state, rides the create
// request body exactly once, and is CLEARED and unmounted the instant the credential is created (the
// form advances to the verify phase, which never renders the token). It is never echoed into a
// response type, persisted, or logged. Base-URL entry mirrors the contract validation
// (`isSafeAtlassianConnectorBaseUrl`) with immediate inline feedback. After save, an inline
// verify-connection step renders the closed status union as actionable copy for standalone
// connectors. Jira Pod creation verifies once automatically and reads current server metadata.

import { useId, useState, type ReactNode, type SubmitEvent } from "react";
import type { AtlassianConnectorProvider } from "@oscharko-dev/keiko-contracts";
import {
  isSafeAtlassianConnectorBaseUrl,
  isUnconfirmedVerification,
} from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import { ApiError } from "@/lib/api";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { bffRequestErrorKind } from "@/lib/http";

import type {
  CreateAtlassianConnectorInput,
  AtlassianConnectorMetadata,
  AtlassianConnectorsClient,
  AtlassianConnectorVerifyStatus,
} from "@/lib/atlassian-connectors-api";
import { providerLabelKey } from "./connector-labels";
import { TextField } from "./TextField";
import { VerifyConnectionStatus } from "./VerifyConnectionStatus";
import { useConnectorOperation } from "./useConnectorOperation";

export type AddConnectorClient = Pick<
  AtlassianConnectorsClient,
  "createConnector" | "verifyConnector" | "listConnectors"
>;

export interface AddConnectorFormProps {
  readonly client: AddConnectorClient;
  readonly onCreated: (metadata: AtlassianConnectorMetadata) => void;
  readonly onClose: () => void;
  readonly jiraLive?: boolean;
}

interface EntryFields {
  readonly provider: AtlassianConnectorProvider;
  readonly displayName: string;
  readonly baseUrl: string;
  readonly email: string;
  readonly token: string;
}

type TextFieldName = "displayName" | "baseUrl" | "email" | "token";
type FieldErrors = Partial<Record<TextFieldName, MessageKey>>;
type Phase =
  | { readonly kind: "entry" }
  | {
      readonly kind: "verify";
      readonly authRef: string;
      readonly status?: AtlassianConnectorVerifyStatus | undefined;
    };

interface TextFieldConfig {
  readonly name: TextFieldName;
  readonly labelKey: MessageKey;
  readonly placeholderKey: MessageKey;
  readonly type?: "text" | "password" | "email";
  readonly hintKey?: MessageKey;
  /** The placeholder a Jira Pod (Jira Data Center) shows instead of the Atlassian Cloud example. */
  readonly livePlaceholderKey?: MessageKey;
}

const DEFAULT_FIELDS: EntryFields = {
  provider: "confluence",
  displayName: "",
  baseUrl: "",
  email: "",
  token: "",
};

// Linear, backtracking-free: one-or-more non-space/non-`@` chars, a single `@`, then the same. The
// disjoint character classes remove the `\S+`/`\S+` ambiguity around `@` (no super-linear matching).
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+$/u;

const TEXT_FIELDS: readonly TextFieldConfig[] = [
  {
    name: "displayName",
    labelKey: "atlassianConnectors.add.displayName",
    placeholderKey: "atlassianConnectors.add.displayNamePlaceholder",
    livePlaceholderKey: "atlassianConnectors.live.displayNamePlaceholder",
  },
  {
    name: "baseUrl",
    labelKey: "atlassianConnectors.add.baseUrl",
    placeholderKey: "atlassianConnectors.add.baseUrlPlaceholder",
    livePlaceholderKey: "atlassianConnectors.live.baseUrlPlaceholder",
  },
  {
    name: "email",
    labelKey: "atlassianConnectors.add.email",
    placeholderKey: "atlassianConnectors.add.emailPlaceholder",
    type: "email",
  },
  {
    name: "token",
    labelKey: "atlassianConnectors.add.token",
    placeholderKey: "atlassianConnectors.add.tokenPlaceholder",
    hintKey: "atlassianConnectors.add.tokenHint",
    type: "password",
  },
];

// Input syntax only: exact target admission belongs to the server's saved-connection policy.
function hasHttpsAddress(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}
function connectorInput(
  fields: EntryFields,
  jiraLive: boolean,
  creationId: string,
): CreateAtlassianConnectorInput {
  const common = {
    displayName: fields.displayName.trim(),
    baseUrl: fields.baseUrl.trim(),
    apiToken: fields.token.trim(),
  };
  return jiraLive
    ? {
        ...common,
        provider: "jira",
        deployment: "data-center",
        authScheme: "bearer-pat",
        livePodCreationRequestId: creationId,
      }
    : { ...common, provider: fields.provider, accountEmail: fields.email };
}
function validateEntry(fields: EntryFields, jiraLive: boolean): FieldErrors {
  const errors: FieldErrors = {};
  if (fields.displayName.trim().length === 0) {
    errors.displayName = "atlassianConnectors.validation.displayName";
  }
  if (
    !(jiraLive ? hasHttpsAddress(fields.baseUrl) : isSafeAtlassianConnectorBaseUrl(fields.baseUrl))
  ) {
    errors.baseUrl = "atlassianConnectors.validation.baseUrl";
  }
  if (!jiraLive && !EMAIL_PATTERN.test(fields.email))
    errors.email = "atlassianConnectors.validation.email";
  if (fields.token.length === 0) errors.token = "atlassianConnectors.validation.token";
  return errors;
}

interface EntryController {
  readonly jiraLive: boolean;
  readonly fields: EntryFields;
  readonly errors: FieldErrors;
  readonly submitError: string | undefined;
  readonly busy: boolean;
  readonly verifying: boolean;
  readonly setText: (name: TextFieldName, value: string) => void;
  readonly setProvider: (provider: AtlassianConnectorProvider) => void;
  readonly submit: (event: SubmitEvent) => void;
}

function recordPostCreateFailure(error: unknown): void {
  reportClientDiagnostic("Connector operation failed.", {
    kind: "other",
    correlationId: error instanceof ApiError ? error.correlationId : undefined,
    errorKind: bffRequestErrorKind(error),
  });
}

interface CreatedConnector {
  readonly authRef: string;
  readonly metadata: AtlassianConnectorMetadata | undefined;
  /** The check after creation; absent when nothing was checked or the check itself failed. */
  readonly status?: AtlassianConnectorVerifyStatus;
}

async function verifyCreatedJiraPod(
  client: AddConnectorClient,
  metadata: AtlassianConnectorMetadata,
): Promise<CreatedConnector> {
  const { authRef } = metadata;
  let status: AtlassianConnectorVerifyStatus | undefined;
  try {
    status = (await client.verifyConnector(authRef)).status;
  } catch (error) {
    recordPostCreateFailure(error);
  }
  const checked = status === undefined ? {} : { status };
  try {
    const listed = (await client.listConnectors()).find((item) => item.authRef === authRef);
    return { authRef, metadata: listed, ...checked };
  } catch (error) {
    recordPostCreateFailure(error);
    // Creation already succeeded. Keep its unverified record so the Hub offers repair, never
    // reinterpret a failed verify/read as permission to replay the secret-bearing create.
    return { authRef, metadata, ...checked };
  }
}

async function createAndVerifyConnector(
  client: AddConnectorClient,
  input: CreateAtlassianConnectorInput,
  jiraLive: boolean,
  onVerifying: () => void,
): Promise<CreatedConnector> {
  const metadata = await client.createConnector(input);
  if (!jiraLive) return { authRef: metadata.authRef, metadata };
  onVerifying();
  return verifyCreatedJiraPod(client, metadata);
}

const CREATE_FAILURE_KEYS: Readonly<Record<string, MessageKey>> = {
  VALIDATION_FAILED: "atlassianConnectors.createFailed.invalid",
  CREDENTIAL_LIMIT_EXCEEDED: "atlassianConnectors.createFailed.limit",
  CREATION_CONFLICT: "atlassianConnectors.createFailed.conflict",
};

/** Why a Jira Pod could not be created, in the person's language; never the server's detail. */
function createFailureKey(error: unknown): MessageKey {
  const known = error instanceof ApiError ? CREATE_FAILURE_KEYS[error.code] : undefined;
  return known ?? "atlassianConnectors.createFailed.other";
}

/** A standalone connector shows the server's own field-level sentence, as before. */
function standaloneFailure(error: unknown, t: ReturnType<typeof useTranslate>): string {
  return error instanceof ApiError ? error.message : t("atlassianConnectors.retry");
}

function withoutFieldError(errors: FieldErrors, name: TextFieldName): FieldErrors {
  if (errors[name] === undefined) return errors;
  const remaining = { ...errors };
  delete remaining[name];
  return remaining;
}

function useAddConnectorEntry(
  client: AddConnectorClient,
  onCreated: (metadata: AtlassianConnectorMetadata) => void,
  onVerifyPhase: (authRef: string, status?: AtlassianConnectorVerifyStatus) => void,
  jiraLive: boolean,
): EntryController {
  const t = useTranslate();
  const [fields, setFields] = useState<EntryFields>(DEFAULT_FIELDS);
  const [creationId] = useState(() => crypto.randomUUID());
  const operation = useConnectorOperation(creationId);
  const [verifying, setVerifying] = useState(false);
  const [errors, setErrors] = useState<FieldErrors>({});
  const setText = (name: TextFieldName, value: string): void => {
    setFields((current) => ({ ...current, [name]: value }));
    setErrors((previous) => withoutFieldError(previous, name));
  };
  const submit = (event: SubmitEvent): void => {
    event.preventDefault();
    if (operation.busy) return;
    const nextErrors = validateEntry(fields, jiraLive);
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) return;
    const input = connectorInput(fields, jiraLive, creationId);
    setFields((current) => ({ ...current, token: "" }));
    operation.run(
      "create",
      () => createAndVerifyConnector(client, input, jiraLive, () => setVerifying(true)),
      (result) => {
        setFields(DEFAULT_FIELDS);
        setVerifying(false);
        if (result.metadata !== undefined) onCreated(result.metadata);
        onVerifyPhase(result.authRef, result.status);
      },
      (error: unknown) => (jiraLive ? t(createFailureKey(error)) : standaloneFailure(error, t)),
    );
  };
  return {
    fields,
    errors,
    submitError: operation.error,
    busy: operation.busy,
    verifying,
    setText,
    setProvider: (provider): void => {
      setFields((current) => ({ ...current, provider }));
    },
    submit,
    jiraLive,
  };
}

function ProviderSelect({
  id,
  value,
  onChange,
  disabled,
}: {
  readonly disabled: boolean;
  readonly id: string;
  readonly value: AtlassianConnectorProvider;
  readonly onChange: (provider: AtlassianConnectorProvider) => void;
}): ReactNode {
  const t = useTranslate();
  return (
    <div className="acx-field">
      <label className="acx-label" htmlFor={id}>
        {t("atlassianConnectors.add.provider")}
      </label>
      <select
        id={id}
        className="acx-select"
        disabled={disabled}
        value={value}
        onChange={(event) => {
          onChange(event.target.value as AtlassianConnectorProvider);
        }}
      >
        <option value="confluence">{t(providerLabelKey("confluence"))}</option>
        <option value="jira">{t(providerLabelKey("jira"))}</option>
      </select>
    </div>
  );
}

/** A Jira Pod's token field carries the one PAT hint; no second paragraph repeats it. */
function fieldHint(cfg: TextFieldConfig, jiraLive: boolean): { hintKey?: MessageKey } {
  if (jiraLive && cfg.name === "token") return { hintKey: "atlassianConnectors.live.patHint" };
  return cfg.hintKey === undefined ? {} : { hintKey: cfg.hintKey };
}

function EntryFieldsView({
  controller,
  prefix,
}: {
  readonly controller: EntryController;
  readonly prefix: string;
}): ReactNode {
  const { fields, errors, busy } = controller;
  return (
    <>
      {!controller.jiraLive ? (
        <ProviderSelect
          id={`${prefix}-provider`}
          value={fields.provider}
          disabled={busy}
          onChange={controller.setProvider}
        />
      ) : null}
      {TEXT_FIELDS.filter((cfg) => !controller.jiraLive || cfg.name !== "email").map((cfg) => (
        <TextField
          key={cfg.name}
          id={`${prefix}-${cfg.name}`}
          labelKey={cfg.labelKey}
          placeholderKey={
            controller.jiraLive
              ? (cfg.livePlaceholderKey ?? cfg.placeholderKey)
              : cfg.placeholderKey
          }
          value={fields[cfg.name]}
          onChange={(value) => controller.setText(cfg.name, value)}
          errorKey={errors[cfg.name]}
          autoComplete="off"
          disabled={busy}
          {...(cfg.type === undefined ? {} : { type: cfg.type })}
          {...fieldHint(cfg, controller.jiraLive)}
        />
      ))}
    </>
  );
}

function submitLabelKey(busy: boolean, jiraLive: boolean, verifying: boolean): MessageKey {
  if (busy && verifying) return "atlassianConnectors.verify.verifying";
  if (busy) return "atlassianConnectors.add.saving";
  return jiraLive ? "atlassianConnectors.live.connect" : "atlassianConnectors.add.submit";
}

function EntryForm({
  controller,
  onClose,
}: {
  readonly controller: EntryController;
  readonly onClose: () => void;
}): ReactNode {
  const t = useTranslate();
  const prefix = useId();
  const { submitError, busy } = controller;
  return (
    <form
      className="acx-form"
      data-testid="acx-add-form"
      aria-busy={busy}
      onSubmit={controller.submit}
    >
      <EntryFieldsView controller={controller} prefix={prefix} />
      {submitError !== undefined ? (
        <ConnectorMessage tone="danger">{submitError}</ConnectorMessage>
      ) : null}
      <div className="acx-actions">
        <Button type="submit" variant="primary" disabled={busy}>
          {t(submitLabelKey(busy, controller.jiraLive, controller.verifying))}
        </Button>
        <Button type="button" variant="default" onClick={onClose} disabled={busy}>
          {t("atlassianConnectors.add.cancel")}
        </Button>
      </div>
    </form>
  );
}

function VerifyPhase({
  client,
  authRef,
  initial,
  onClose,
}: {
  readonly client: AddConnectorClient;
  readonly authRef: string;
  readonly initial?: AtlassianConnectorVerifyStatus | undefined;
  readonly onClose: () => void;
}): ReactNode {
  const t = useTranslate();
  const operation = useConnectorOperation(authRef);
  const { busy, error } = operation;
  const [status, setStatus] = useState<AtlassianConnectorVerifyStatus | undefined>(initial);
  const runVerify = (): void =>
    operation.run(
      "verify",
      () => client.verifyConnector(authRef),
      (result) => setStatus(result.status),
    );
  return (
    <div className="acx-form" data-testid="acx-add-verify">
      <div className="acx-actions">
        <Button type="button" variant="primary" onClick={runVerify} disabled={busy}>
          {busy
            ? t("atlassianConnectors.verify.verifying")
            : t("atlassianConnectors.verify.button")}
        </Button>
        {/* The connection is saved by now, so there is nothing left to cancel. */}
        <Button type="button" variant="default" onClick={onClose}>
          {t("common.close")}
        </Button>
      </div>
      {error !== undefined ? <ConnectorMessage tone="danger">{error}</ConnectorMessage> : null}
      {status !== undefined ? <VerifyConnectionStatus status={status} /> : null}
    </div>
  );
}

export function AddConnectorForm({
  client,
  onCreated,
  onClose,
  jiraLive = false,
}: AddConnectorFormProps): ReactNode {
  const [phase, setPhase] = useState<Phase>({ kind: "entry" });
  const controller = useAddConnectorEntry(
    client,
    onCreated,
    (authRef, status) => {
      // An answer that proves nothing stores no result, so only the dialog can say so.
      if (jiraLive && !isUnconfirmedVerification(status)) onClose();
      else setPhase({ kind: "verify", authRef, status });
    },
    jiraLive,
  );
  const close = (): void => {
    controller.setText("token", "");
    onClose();
  };
  if (phase.kind === "verify") {
    return (
      <VerifyPhase client={client} authRef={phase.authRef} initial={phase.status} onClose={close} />
    );
  }
  return <EntryForm controller={controller} onClose={close} />;
}
