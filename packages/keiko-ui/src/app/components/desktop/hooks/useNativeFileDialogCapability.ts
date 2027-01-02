// Epic #1941 — reactive wrapper over the memoized native-dialog capability (ADR-0118 D4).
// Renders `false` until the BFF answers, so Browse buttons start disabled and enable once the
// platform is confirmed; unsupported platforms keep manual path entry as the only input.

import { useEffect, useState } from "react";
import { useCodingAppSessionRedemptions } from "../../../../lib/coding-app-session-client";
import type { NativeFileDialogCapability, NativeFileDialogMode } from "../../../../lib/types";
import {
  nativeFileDialogCapability,
  nativeFileDialogSupported,
} from "../../../../lib/native-file-dialog";

const UNKNOWN: NativeFileDialogCapability = { supported: false, modes: [] };
const SEPARATE_DIALOGS: readonly NativeFileDialogMode[] = [
  "open-file",
  "open-files",
  "open-directory",
];

// Both answers come from the same memoized capability fetch. A supported host whose mode list is
// unknown opens the three separate dialogs, the set every supported platform has.
async function loadModes(): Promise<NativeFileDialogCapability> {
  if (!(await nativeFileDialogSupported())) return UNKNOWN;
  const capability = await nativeFileDialogCapability();
  return { supported: true, modes: capability.supported ? capability.modes : SEPARATE_DIALOGS };
}

/** The capability, and whether the server has answered yet: before that it reads unsupported. */
export interface NativeFileDialogModes extends NativeFileDialogCapability {
  readonly loaded: boolean;
}

// A read refused for a missing browser connection is not kept, so a new session asks it again.
/** What the server can open: no dialog at all, the separate dialogs, or also the combined one. */
export function useNativeFileDialogModes(): NativeFileDialogModes {
  const [capability, setCapability] = useState<NativeFileDialogModes>({
    ...UNKNOWN,
    loaded: false,
  });

  const redemptions = useCodingAppSessionRedemptions();

  useEffect(() => {
    let alive = true;
    void loadModes().then((value) => {
      if (alive) setCapability({ ...value, loaded: true });
    });
    return (): void => {
      alive = false;
    };
  }, [redemptions]);

  return capability;
}

export function useNativeFileDialogCapability(): boolean {
  const [supported, setSupported] = useState(false);

  const redemptions = useCodingAppSessionRedemptions();

  useEffect(() => {
    let alive = true;
    void nativeFileDialogSupported().then((value) => {
      if (alive) setSupported(value);
    });
    return () => {
      alive = false;
    };
  }, [redemptions]);

  return supported;
}
