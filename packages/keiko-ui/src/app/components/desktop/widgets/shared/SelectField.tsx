"use client";

import { useId, type ReactNode } from "react";
import KeikoSelect from "../../KeikoSelect";
import styles from "./SelectField.module.css";

interface SelectFieldOption<T extends string> {
  readonly value: T;
  readonly label: string;
  readonly disabled?: boolean;
}

interface SelectFieldProps<T extends string> {
  readonly label: string;
  /** The label is already on the row beside the control: keep it for a screen reader only. */
  readonly labelHidden?: boolean;
  readonly value: T;
  readonly options: readonly SelectFieldOption<T>[];
  readonly onChange: (value: T) => void;
  readonly disabled?: boolean;
}

/**
 * A labelled choice in a form. It wraps the one product select, because a native select opens the
 * operating system's list and ignores Keiko's light and dark theme (design-system/components.html).
 */
export function SelectField<T extends string>({
  label,
  labelHidden = false,
  value,
  options,
  onChange,
  disabled = false,
}: SelectFieldProps<T>): ReactNode {
  const labelId = useId();
  return (
    <div className={styles.cmpSelectField}>
      {labelHidden ? null : <span id={labelId}>{label}</span>}
      <KeikoSelect
        value={value}
        {...(labelHidden ? { ariaLabel: label } : { ariaLabelledBy: labelId })}
        attached={false}
        showMenuHeader={false}
        disabled={disabled}
        sections={[{ options }]}
        onValueChange={(next) => {
          const chosen = options.find((option) => option.value === next);
          if (chosen !== undefined) onChange(chosen.value);
        }}
      />
    </div>
  );
}
