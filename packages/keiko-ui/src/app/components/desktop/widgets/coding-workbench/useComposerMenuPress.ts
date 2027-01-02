import { reportCodingWorkbenchInteraction } from "@/lib/coding-workbench-interaction";
import { useComposerMenuPress as useMenuPress } from "../../composer/useComposerMenuPress";

export function useComposerMenuPress(): ReturnType<typeof useMenuPress> {
  return useMenuPress(() => {
    reportCodingWorkbenchInteraction({ interaction: "composer-menu-press-kept" });
  });
}
