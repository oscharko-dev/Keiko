"use client";

import { createContext, useContext } from "react";
import {
  DEFAULT_MODEL_SPEED_THRESHOLDS,
  isModelSpeedThresholds,
  type ModelSpeedThresholds,
} from "@oscharko-dev/keiko-contracts/runtime/diagnostics";

// The installation's speed thresholds (`GET /api/health` → `modelSpeed`), provided once by the
// workspace shell; every Chat and Coding Workbench indicator reads them from here.
export const ModelSpeedThresholdsContext = createContext<ModelSpeedThresholds>(
  DEFAULT_MODEL_SPEED_THRESHOLDS,
);

/**
 * The thresholds the server named, or the defaults for an older or invalid answer. It lives here,
 * beside the context the first-load shell provides, so the shell does not pull the indicator's
 * arithmetic (`@/lib/model-speed`) into the initial page chunk.
 */
export function modelSpeedThresholdsOf(value: unknown): ModelSpeedThresholds {
  return isModelSpeedThresholds(value) ? value : DEFAULT_MODEL_SPEED_THRESHOLDS;
}

export function useModelSpeedThresholds(): ModelSpeedThresholds {
  return useContext(ModelSpeedThresholdsContext);
}
