// Issue #2245 (Epic #2238) — a small labelled text field used across the connector forms. Keeps
// each form's render short (≤50 lines) and gives every input an associated <label>, inline hint,
// and role="alert" error wired via aria-describedby.

import type { ReactNode } from "react";
import { useOptionalWidgetTranslate as useTranslate } from "@/lib/optional-widget-i18n";
import type { WidgetMessageKey as MessageKey } from "@/lib/optional-widget-i18n";

import { FieldMessage } from "./ConnectorMessage";

export interface TextFieldProps {
  readonly id: string;
  readonly labelKey: MessageKey;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly type?: "text" | "password" | "email";
  readonly placeholderKey?: MessageKey;
  readonly hintKey?: MessageKey | undefined;
  readonly errorKey?: MessageKey | undefined;
  readonly autoComplete?: string;
  readonly disabled?: boolean;
}

export function TextField(props: TextFieldProps): ReactNode {
  const t = useTranslate();
  const { id, value, onChange, errorKey, hintKey } = props;
  const messageId = hintKey === undefined && errorKey === undefined ? undefined : `${id}-message`;
  return (
    <div className="acx-field">
      <label className="acx-label" htmlFor={id}>
        {t(props.labelKey)}
      </label>
      <input
        id={id}
        className="acx-input"
        type={props.type ?? "text"}
        value={value}
        disabled={props.disabled ?? false}
        autoComplete={props.autoComplete ?? "off"}
        aria-invalid={errorKey !== undefined}
        aria-describedby={messageId}
        {...(props.placeholderKey === undefined ? {} : { placeholder: t(props.placeholderKey) })}
        onChange={(event) => {
          onChange(event.target.value);
        }}
      />
      {messageId !== undefined ? (
        <FieldMessage
          id={messageId}
          hint={hintKey === undefined ? undefined : t(hintKey)}
          error={errorKey === undefined ? undefined : t(errorKey)}
        />
      ) : null}
    </div>
  );
}
