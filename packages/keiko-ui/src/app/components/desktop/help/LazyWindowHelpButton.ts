import dynamic from "next/dynamic";
import { unavailableModule } from "@/lib/unavailable-module";
import type { WindowHelpButtonProps } from "./WindowHelpButton";

// Issue #4650 (ADR-0042 D3.6): the help button, its explanation and their texts stay out of the first
// page load. When the module cannot load, only the button is missing; F1 still opens the guide and
// the window keeps working.
export const LazyWindowHelpButton = dynamic<WindowHelpButtonProps>(
  () =>
    import("./helpModule")
      .then((module) => module.WindowHelpButton)
      .catch((error: unknown) =>
        unavailableModule("Window help button module could not load.", "window-help-button", error),
      ),
  { ssr: false, loading: () => null },
);
