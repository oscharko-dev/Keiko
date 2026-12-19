import Image from "next/image";
import type { ReactNode } from "react";
import type { LocalKnowledgeConnectorKind } from "./connector-drag";

// The one owner of the Knowledge Pod marks (design-system/knowledge-pods.html#marks). A mark beside a
// visible kind name is decorative (`aria-hidden`); a mark without one carries the kind's name as its
// accessible name (`label`).

interface MarkProps {
  readonly size?: number;
  /** The kind's name, when no visible text beside the mark says it. */
  readonly label?: string;
}

function a11yProps(label: string | undefined): {
  readonly "aria-hidden"?: "true";
  readonly role?: "img";
  readonly "aria-label"?: string;
} {
  return label === undefined ? { "aria-hidden": "true" } : { role: "img", "aria-label": label };
}

/** Keiko's pod hexagon, in the accent colour of its container (`currentColor`). */
export function PodMark({ size = 15, label }: MarkProps): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none" {...a11yProps(label)}>
      <path
        d="M5.2 1.8h9.6l4.6 8.2-4.6 8.2H5.2L.6 10z"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * A collection: three pod hexagons lying in a stack, in the pod mark's colour. Same width and
 * shoulder as the pod mark; stroke 1.7 keeps the three layers apart at 16 px.
 */
export function PodSetMark({ size = 15, label }: MarkProps): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      {...a11yProps(label)}
    >
      <path d="M5.4 1.3h9.2l4.5 4.3-4.5 4.3H5.4L.9 5.6z" />
      <path d="M.9 10.3l4.5 4.2h9.2l4.5-4.2" />
      <path d="M.9 14.5l4.5 4.2h9.2l4.5-4.2" />
    </svg>
  );
}

/**
 * The GitHub mark in `currentColor`: black on light, white on dark, as GitHub's logo guidance
 * allows. Source: @primer/octicons 19.44.0 `mark-github-16`, MIT License, Copyright (c) GitHub Inc.
 * Inline, because `currentColor` does not reach through an `<img>`.
 */
export function GitHubMark({ size = 15, label }: MarkProps): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" {...a11yProps(label)}>
      <path
        fill="currentColor"
        d="M6.766 11.328c-2.063-.25-3.516-1.734-3.516-3.656 0-.781.281-1.625.75-2.188-.203-.515-.172-1.609.063-2.062.625-.078 1.468.25 1.968.703.594-.187 1.219-.281 1.985-.281.765 0 1.39.094 1.953.265.484-.437 1.344-.765 1.969-.687.218.422.25 1.515.046 2.047.5.593.766 1.39.766 2.203 0 1.922-1.453 3.375-3.547 3.64.531.344.89 1.094.89 1.954v1.625c0 .468.391.734.86.547C13.781 14.359 16 11.53 16 8.03 16 3.61 12.406 0 7.984 0 3.563 0 0 3.61 0 8.031a7.88 7.88 0 0 0 5.172 7.422c.422.156.828-.125.828-.547v-1.25c-.219.094-.5.156-.75.156-1.031 0-1.64-.562-2.078-1.609-.172-.422-.36-.672-.719-.719-.187-.015-.25-.093-.25-.187 0-.188.313-.328.625-.328.453 0 .844.281 1.25.86.313.452.64.655 1.031.655s.641-.14 1-.5c.266-.265.47-.5.657-.656"
      />
    </svg>
  );
}

/** Atlassian's official Jira tile, unmodified (assets/brands/README.md). */
export function JiraMark({ size = 15, label }: MarkProps): ReactNode {
  return (
    <Image
      src="/assets/brands/jira.svg?v=ad20a139"
      alt={label ?? ""}
      width={size}
      height={size}
      unoptimized
    />
  );
}

/**
 * Shared Pod identity: the same mark at list, drag-preview and workspace sizes. Jira keeps its
 * trademark name as the accessible name, as before; the other marks sit beside a visible name.
 */
export function PodIcon({
  kind,
  size = 15,
}: {
  readonly kind: LocalKnowledgeConnectorKind;
  readonly size?: number;
}): ReactNode {
  if (kind === "github-live") return <GitHubMark size={size} />;
  if (kind === "jira-live")
    return <JiraMark size={size} label={/* i18n-exempt: Jira is a product trademark. */ "Jira"} />;
  if (kind === "capsule-set") return <PodSetMark size={size} />;
  return <PodMark size={size} />;
}
