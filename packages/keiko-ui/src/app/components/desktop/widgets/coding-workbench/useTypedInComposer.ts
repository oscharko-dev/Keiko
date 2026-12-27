import { useCallback, useState } from "react";

/**
 * Whether the person has typed into the composer since it was shown. A draft restored from before a
 * reload is not typing: it still belongs to the task it was written for.
 */
export function useTypedInComposer(
  text: string,
  onChange: (value: string) => void,
): { readonly typed: string; readonly change: (value: string) => void } {
  const [edited, setEdited] = useState(false);
  const change = useCallback(
    (value: string): void => {
      setEdited(true);
      onChange(value);
    },
    [onChange],
  );
  return { typed: edited ? text : "", change };
}
