"use client";

import { FileTypeIcon } from "../files/FileTypeIcon";
import styles from "./ViewerFileJump.module.css";
import { useState, type ReactNode } from "react";

/** One id per listed file that survives a changed list; a path may be listed more than once. */
function fileIds(files: readonly { readonly path: string }[]): readonly string[] {
  const seen = new Map<string, number>();
  return files.map(({ path }) => {
    const earlier = seen.get(path) ?? 0;
    seen.set(path, earlier + 1);
    return `${String(earlier)}:${path}`;
  });
}

/**
 * Choosing an option leaves focus on the select until the person submits the jump. The select names
 * the shown file, or the file the person chose while that one is shown, wherever a list that is read
 * again puts it.
 */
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
  const ids = fileIds(files);
  const shown = ids[Math.max(0, activeIndex)] ?? "";
  const [choice, setChoice] = useState({ shown, id: shown });
  const selected = choice.shown === shown && ids.includes(choice.id) ? choice.id : shown;
  return (
    <form
      className={className}
      onSubmit={(event) => {
        event.preventDefault();
        const index = ids.indexOf(selected);
        if (index >= 0) onJump(index);
      }}
    >
      <label>
        <span>{label}</span>
        {/* A native option holds no drawing: the chosen file's type stands beside the list. */}
        <span className={styles.cmpChosen}>
          <FileTypeIcon name={files[ids.indexOf(selected)]?.path ?? ""} size={16} />
          <select
            value={selected}
            onChange={(event) => setChoice({ shown, id: event.currentTarget.value })}
          >
            {files.map((file, index) => (
              <option key={ids[index]} value={ids[index]}>
                {file.path}
              </option>
            ))}
          </select>
        </span>
      </label>
      <button type="submit">{submitLabel}</button>
    </form>
  );
}
