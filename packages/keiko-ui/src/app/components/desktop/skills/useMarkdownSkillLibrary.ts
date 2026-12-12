"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  MARKDOWN_SKILL_LIMITS,
  type MarkdownSkillDocument,
  type MarkdownSkillMetadata,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  deleteMarkdownSkill,
  exportMarkdownSkill,
  fetchMarkdownSkills,
  markdownSkillUpload,
  readMarkdownSkill,
  saveMarkdownSkill,
} from "@/lib/markdown-skills-api";
import { markdownSkillRefusalOf, type MarkdownSkillRefusal } from "@/lib/markdown-skill-refusal";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { correlationIdOf } from "@/lib/client-error-summary";
import { bffRequestErrorKind, isBrowserSessionRequired } from "@/lib/http";
import { useCodingAppSessionRedemptions } from "@/lib/coding-app-session-client";

/**
 * What the library last failed with: a generic request failure (reload is the advice), a browser
 * that is no longer paired (the launcher is the advice), a refused file size or name, or a save the
 * server refused for a reason the person can fix in the text.
 */
export type MarkdownSkillLibraryError =
  "request" | "session" | "file" | ({ readonly kind: "refused" } & MarkdownSkillRefusal);

export interface MarkdownSkillLibrary {
  readonly skills: readonly MarkdownSkillMetadata[];
  readonly preview: MarkdownSkillDocument | undefined;
  readonly busy: boolean;
  readonly available: boolean;
  readonly error: MarkdownSkillLibraryError | undefined;
  readonly refresh: () => Promise<void>;
  readonly inspect: (skill: MarkdownSkillMetadata) => Promise<void>;
  readonly upload: (file: File, previous?: MarkdownSkillMetadata) => Promise<void>;
  readonly remove: (skill: MarkdownSkillMetadata) => Promise<void>;
  readonly download: (skill: MarkdownSkillMetadata) => Promise<void>;
}

export function downloadSkillMarkdown(content: string, name: string): void {
  const url = URL.createObjectURL(new Blob([content], { type: "text/markdown;charset=utf-8" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/**
 * A refused save keeps its closed reason and the ingress's session refusal stays a session loss;
 * any other failure is the generic request failure.
 */
function libraryErrorOf(error: unknown): MarkdownSkillLibraryError {
  if (isBrowserSessionRequired(error)) return "session";
  const refusal = markdownSkillRefusalOf(error);
  return refusal === undefined ? "request" : { kind: "refused", ...refusal };
}

function reportLibraryFailure(error: unknown): void {
  reportClientDiagnostic("Private skill library request failed.", {
    correlationId: correlationIdOf(error),
    errorKind: bffRequestErrorKind(error),
    errorEvidence: clientErrorEvidence(error),
  });
}

function useLibraryRequest(): {
  readonly busy: boolean;
  readonly error: MarkdownSkillLibrary["error"];
  readonly setError: (value: MarkdownSkillLibrary["error"]) => void;
  readonly active: { current: boolean };
  readonly run: (operation: () => Promise<void>, queueRead?: boolean) => Promise<void>;
} {
  const [error, setError] = useState<MarkdownSkillLibrary["error"]>();
  const [busy, setBusy] = useState(true);
  const active = useRef(true);
  const locked = useRef(false);
  const trailingRead = useRef<(() => Promise<void>) | undefined>(undefined);
  useEffect(() => {
    active.current = true;
    return (): void => {
      active.current = false;
    };
  }, []);
  const run = useCallback(async function runRequest(
    operation: () => Promise<void>,
    queueRead = false,
  ): Promise<void> {
    if (locked.current) {
      if (queueRead) trailingRead.current = operation;
      return;
    }
    locked.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await operation();
      if (active.current) setError(undefined);
    } catch (error_) {
      if (active.current) setError(libraryErrorOf(error_));
      reportLibraryFailure(error_);
    } finally {
      locked.current = false;
      const next = trailingRead.current;
      trailingRead.current = undefined;
      if (active.current && next !== undefined) await runRequest(next);
      else if (active.current) setBusy(false);
    }
  }, []);
  return { busy, error, setError, active, run };
}

export function useMarkdownSkillLibrary(onChange: () => Promise<void>): MarkdownSkillLibrary {
  const [skills, setSkills] = useState<readonly MarkdownSkillMetadata[]>([]);
  const [preview, setPreview] = useState<MarkdownSkillDocument>();
  const [available, setAvailable] = useState(false);
  const invalidatedPreview = useRef(false);
  const request = useLibraryRequest();
  const { active, run } = request;
  const reload = useCallback(async (): Promise<void> => {
    if (active.current) setAvailable(false);
    if (invalidatedPreview.current) {
      invalidatedPreview.current = false;
      if (active.current) setPreview(undefined);
    }
    const next = await fetchMarkdownSkills();
    if (active.current) {
      setSkills(next);
      setAvailable(true);
    }
  }, [active]);
  const refresh = useCallback(() => run(reload, true), [run, reload]);
  const refreshSession = useCallback(() => {
    invalidatedPreview.current = true;
    return refresh();
  }, [refresh]);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  useLibrarySessionRefresh(request.busy, refreshSession);
  return {
    skills: available ? skills : [],
    preview: available ? preview : undefined,
    busy: request.busy,
    available,
    error: request.error,
    refresh,
    ...libraryActions({ ...request, reload, setPreview, onChange }),
  };
}

/** Coalesce session refreshes behind an in-flight request; never replay a mutation. */
function useLibrarySessionRefresh(busy: boolean, refresh: () => Promise<void>): void {
  const redemptions = useCodingAppSessionRedemptions();
  const refreshed = useRef(redemptions);
  useEffect(() => {
    if (busy || refreshed.current === redemptions) return;
    refreshed.current = redemptions;
    void refresh();
  }, [busy, redemptions, refresh]);
}

function libraryActions({
  active,
  run,
  reload,
  setPreview,
  onChange,
  setError,
}: ReturnType<typeof useLibraryRequest> & {
  readonly reload: () => Promise<void>;
  readonly setPreview: (value: MarkdownSkillDocument | undefined) => void;
  readonly onChange: () => Promise<void>;
}): Pick<MarkdownSkillLibrary, "inspect" | "upload" | "remove" | "download"> {
  return {
    inspect: (skill) =>
      run(async () => {
        const result = await readMarkdownSkill(skill);
        if (active.current) setPreview(result);
      }),
    upload: (file, previous): Promise<void> => {
      if (
        file.size === 0 ||
        file.size > MARKDOWN_SKILL_LIMITS.importBytes ||
        !/\.md$/iu.test(file.name)
      ) {
        setError("file");
        return Promise.resolve();
      }
      return run(async () => {
        const result = await saveMarkdownSkill(await markdownSkillUpload(file), previous);
        if (active.current) setPreview(result);
        await reload();
        await onChange();
      });
    },
    remove: (skill) =>
      run(async () => {
        await deleteMarkdownSkill(skill);
        if (active.current) setPreview(undefined);
        await reload();
        await onChange();
      }),
    download: (skill) =>
      run(async () => {
        const result = await exportMarkdownSkill(skill);
        if (active.current) downloadSkillMarkdown(result.content, result.fileName);
      }),
  };
}
