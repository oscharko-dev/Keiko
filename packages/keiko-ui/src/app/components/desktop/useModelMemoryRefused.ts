"use client";

import { useEffect, useState } from "react";
import { fetchConfig } from "@/lib/api";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { correlationIdOf } from "@/lib/client-error-summary";
import { bffRequestErrorKind } from "@/lib/http";
import type { SetupStep } from "@/lib/setup-condition";
import { useAskAgainOnSessionReturn } from "./hooks/useAskAgainOnSessionReturn";

// A stored model record the server refused for its permissions or owner explains why the model is no
// longer activated. It explains nothing else: a removed model or a too small context keeps its words.
export function useModelMemoryRefused(
  step: SetupStep | null,
  surface: "chat" | "coding workbench",
): boolean {
  const [refused, setRefused] = useState(false);
  const [askedAgain, setAskedAgain] = useState(0);
  const noteFailure = useAskAgainOnSessionReturn(() => setAskedAgain((count) => count + 1));
  useEffect(() => {
    let current = true;
    if (step === null) return undefined;
    fetchConfig().then(
      (answer) => {
        if (current) setRefused(answer.config?.modelMemoryRefused === true);
      },
      (error: unknown) => {
        noteFailure(error);
        reportClientDiagnostic(`[keiko] ${surface} setup hint: model record state unread`, {
          correlationId: correlationIdOf(error),
          errorKind: bffRequestErrorKind(error),
          errorEvidence: clientErrorEvidence(error),
        });
      },
    );
    return (): void => {
      current = false;
    };
  }, [askedAgain, noteFailure, step, surface]);
  return step === "activate-model" && refused;
}
