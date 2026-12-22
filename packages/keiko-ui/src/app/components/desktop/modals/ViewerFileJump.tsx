"use client";

import { useLayoutEffect, useRef, type ReactNode } from "react";

/** Choosing an option leaves focus on the select until the person submits the jump. */
export function ViewerFileJump({
  files,
  activeIndex = 0,
  className,
  label,
  submitLabel,
  onJump,
}: {
  readonly files: readonly { readonly path: string }[];
  readonly activeIndex?: number;
  readonly className: string | undefined;
  readonly label: string;
  readonly submitLabel: string;
  readonly onJump: (index: number) => void;
}): ReactNode {
  const choice = useRef<HTMLSelectElement>(null);
  // A list read again may move the shown file; the select follows it without losing focus.
  useLayoutEffect(() => {
    if (choice.current !== null) choice.current.selectedIndex = Math.max(0, activeIndex);
  }, [activeIndex]);
  return (
    <form
      className={className}
      onSubmit={(event) => {
        event.preventDefault();
        const index = choice.current?.selectedIndex ?? -1;
        if (index >= 0) onJump(index);
      }}
    >
      <label>
        <span>{label}</span>
        <select ref={choice} defaultValue={String(Math.max(0, activeIndex))}>
          {files.map((file, index) => (
            <option key={`${file.path}:${String(index)}`} value={String(index)}>
              {file.path}
            </option>
          ))}
        </select>
      </label>
      <button type="submit">{submitLabel}</button>
    </form>
  );
}
