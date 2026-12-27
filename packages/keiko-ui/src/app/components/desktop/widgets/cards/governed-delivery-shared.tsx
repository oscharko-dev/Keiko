"use client";

import { useCallback, useRef, useState, type CSSProperties, type ReactNode } from "react";
import {
  ApiError,
  type GitDeliveryMutationResponse,
  type GitDeliveryMutationStatus,
} from "@/lib/api";
import {
  useOptionalWidgetTranslate,
  type OptionalWidgetTranslate,
} from "@/lib/optional-widget-i18n";
import { Icons } from "../../Icons";
import { codedMessage } from "@/lib/browser-session-wait";
import { TechnicalDetails } from "./git-client/person-send-notice";

const GitIcon = Icons.git;
const CheckIcon = Icons.check;
const InfoIcon = Icons.info;

const FIELD_STYLE: CSSProperties = {
  width: "100%",
  padding: "var(--space-2)",
  border: "1px solid var(--border-default)",
  borderRadius: "var(--radius-control)",
  background: "var(--background-secondary)",
  color: "var(--text-body)",
  fontSize: "var(--text-body-sm)",
};

const FIELD_LABEL_STYLE: CSSProperties = {
  fontSize: "var(--text-caption)",
  color: "var(--fg-muted)",
  display: "flex",
  flexDirection: "column",
  gap: "var(--space-1)",
  flex: 1,
};

const FACT_STYLE: CSSProperties = {
  fontSize: "var(--text-caption)",
  color: "var(--fg-muted)",
  margin: 0,
};

/** One labelled text input of the governed delivery forms. */
export function GovernedField(props: {
  readonly label: string;
  readonly value: string;
  readonly disabled: boolean;
  readonly onChange: (value: string) => void;
  readonly labelInput?: boolean;
  readonly inputClassName?: string | undefined;
}): ReactNode {
  return (
    <label style={FIELD_LABEL_STYLE}>
      {props.label}{" "}
      <input
        className={props.inputClassName}
        style={props.inputClassName === undefined ? FIELD_STYLE : undefined}
        value={props.value}
        disabled={props.disabled}
        onChange={(event) => props.onChange(event.target.value)}
        aria-label={props.labelInput === true ? props.label : undefined}
      />
    </label>
  );
}

/** The empty state shown while no project is selected. */
export function GovernedEmpty(props: {
  readonly testId: string;
  readonly text: string;
}): ReactNode {
  return (
    <div
      data-testid={props.testId}
      style={{
        padding: "var(--space-4)",
        color: "var(--fg-muted)",
        fontSize: "var(--text-body-sm)",
      }}
    >
      <p>
        <GitIcon size={13} /> {props.text}
      </p>
    </div>
  );
}

/** Recommendation and policy rows shared by the merge and pull-request readiness panels. */
export function GovernedPolicyFacts(props: {
  readonly recommendation: string;
  readonly policyOutcome: string;
  readonly policyBlockReason: string | undefined;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  return (
    <>
      <p style={FACT_STYLE} data-field="recommendation">
        {t("governedDelivery.ui.recommendation", { value: props.recommendation })}
      </p>
      <p style={FACT_STYLE} data-field="policy">
        {t("governedDelivery.ui.policy", { value: props.policyOutcome })}
        {props.policyBlockReason === undefined ? "" : ` (${props.policyBlockReason})`}
      </p>
    </>
  );
}

interface GovernedFieldSpec {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
}

/** A wrapping row of labelled inputs, described as data. */
export function GovernedFieldRow(props: {
  readonly disabled: boolean;
  readonly fields: readonly GovernedFieldSpec[];
  readonly className?: string | undefined;
  readonly inputClassName?: string | undefined;
}): ReactNode {
  return (
    <div
      className={props.className}
      style={
        props.className === undefined
          ? { display: "flex", gap: "var(--space-2)", flexWrap: "wrap" }
          : undefined
      }
    >
      {props.fields.map((field) => (
        <GovernedField
          key={field.label}
          label={field.label}
          value={field.value}
          disabled={props.disabled}
          onChange={field.onChange}
          inputClassName={props.inputClassName}
        />
      ))}
    </div>
  );
}

export function formatGovernedDeliveryError(err: unknown): string {
  if (err instanceof ApiError) return codedMessage(err.message, err.code);
  if (err instanceof Error) return err.message;
  return "An unexpected error occurred.";
}

interface DeliveryRequestState {
  readonly busy: boolean;
  readonly error: string | null;
}

type PreviewRequest<Arguments, Preview> = (input: Arguments) => Promise<Preview>;

/** Serialize preview and execute responses for a single governed card. */
export function useGovernedDeliveryPreview<Input, Preview, State extends DeliveryRequestState>(
  initial: State,
  requestPreview: PreviewRequest<Input, Preview>,
  settlePreview: (state: State, input: Input, preview: Preview) => State,
): {
  readonly state: State;
  readonly setState: React.Dispatch<React.SetStateAction<State>>;
  readonly begin: () => number;
  readonly isCurrent: (token: number) => boolean;
  readonly handleError: (error: unknown, token: number) => void;
  readonly runPreview: (input: Input) => Promise<Preview | null>;
} {
  const [state, setState] = useState(initial);
  const seq = useRef(0);
  const begin = useCallback((): number => (seq.current += 1), []);
  const isCurrent = useCallback((token: number): boolean => token === seq.current, []);
  const handleError = useCallback(
    (err: unknown, token: number): void => {
      if (!isCurrent(token)) return;
      setState((s) => ({ ...s, busy: false, error: formatGovernedDeliveryError(err) }));
    },
    [isCurrent],
  );
  const runPreview = useCallback(
    async (input: Input): Promise<Preview | null> => {
      const token = begin();
      setState((s) => ({ ...s, busy: true, error: null }));
      try {
        const preview = await requestPreview(input);
        if (!isCurrent(token)) return null;
        setState((s) => settlePreview(s, input, preview));
        return preview;
      } catch (error) {
        handleError(error, token);
        return null;
      }
    },
    [begin, handleError, isCurrent, requestPreview, settlePreview],
  );
  return { state, setState, begin, isCurrent, handleError, runPreview };
}

/** Announce common delivery progress through each card's existing live region. */
export function governedDeliveryLiveText(
  state: DeliveryRequestState & {
    readonly outcome: { readonly status: GitDeliveryMutationStatus } | null;
    readonly preview: { readonly recommendation: string } | null;
  },
  t: OptionalWidgetTranslate,
  pendingMessage = "",
): string {
  if (state.busy) return t("governedDelivery.ui.mergeRunning");
  if (state.error !== null) return t("governedDelivery.ui.mergeError");
  if (pendingMessage !== "") return pendingMessage;
  if (state.outcome !== null) return t(`governedDelivery.mergeOutcome.${state.outcome.status}`);
  if (state.preview !== null) return t("governedDelivery.ui.mergePreviewReady");
  return "";
}

export function governedDeliveryOutcomeDetails(
  outcome: GitDeliveryMutationResponse & {
    readonly recoveryDisposition?: string;
    readonly recoveryActionHint?: string;
  },
  rejectionReason: string | undefined,
): readonly string[] {
  return [
    ...(outcome.preflightFindingCodes ?? []).map((code) => `preflight: ${code}`),
    ...(outcome.requiredApprovers ?? []).map((name) => `approver: ${name}`),
    ...(rejectionReason === undefined ? [] : [`rejected: ${rejectionReason}`]),
    ...(outcome.recoveryDisposition === undefined
      ? []
      : [`recover: ${outcome.recoveryDisposition}`]),
    ...(outcome.recoveryActionHint === undefined ? [] : [`hint: ${outcome.recoveryActionHint}`]),
    ...(outcome.executionErrorCode === undefined ? [] : [`error: ${outcome.executionErrorCode}`]),
  ];
}

/** The shared result and error view used by the governed remote delivery cards. */
export function GovernedDeliveryOutcome({
  result,
  error,
  testId,
  details,
}: {
  readonly result: { readonly status: GitDeliveryMutationStatus } | null;
  readonly error: string | null;
  readonly testId: string;
  readonly details: readonly string[];
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  if (error !== null) {
    return (
      <div>
        <p
          role="alert"
          style={{ fontSize: "var(--text-body-sm)", color: "var(--feedback-danger)" }}
        >
          <InfoIcon size={12} /> {t("governedDelivery.ui.mergeError")}
        </p>
        <TechnicalDetails codes={[error]} />
      </div>
    );
  }
  if (result === null) return null;
  return (
    <div
      data-testid={testId}
      style={{ display: "flex", flexDirection: "column", gap: "var(--space-1)" }}
    >
      <p style={{ fontSize: "var(--text-body-sm)", color: "var(--text-body)", margin: 0 }}>
        <CheckIcon size={12} /> {t(`governedDelivery.mergeOutcome.${result.status}`)}
      </p>
      <TechnicalDetails codes={details} />
    </div>
  );
}
