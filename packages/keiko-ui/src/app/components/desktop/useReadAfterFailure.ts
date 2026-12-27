"use client";
import { useState } from "react";

/**
 * Whether a list that could not be read is being read again right now. While it is, the Retry that
 * answered the failure stays in place, inert, so the person who stands on it keeps the focus and is
 * still there if the read fails again. A refresh of a list that was read stays quiet.
 */
export function useReadAfterFailure({
  loading,
  failed,
}: {
  readonly loading: boolean;
  readonly failed: boolean;
}): boolean {
  const [unread, setUnread] = useState(failed);
  if (failed && !unread) setUnread(true);
  else if (unread && !failed && !loading) setUnread(false);
  return unread && loading && !failed;
}
