"use client";

import { createContext, useContext } from "react";
import { DEFAULT_MODEL_SPEED_THRESHOLDS, type ModelSpeedThresholds } from "@/lib/model-speed";

// The installation's speed thresholds (`GET /api/health` → `modelSpeed`), provided once by the
// workspace shell; every Chat and Coding Workbench indicator reads them from here.
export const ModelSpeedThresholdsContext = createContext<ModelSpeedThresholds>(
  DEFAULT_MODEL_SPEED_THRESHOLDS,
);

export function useModelSpeedThresholds(): ModelSpeedThresholds {
  return useContext(ModelSpeedThresholdsContext);
}
