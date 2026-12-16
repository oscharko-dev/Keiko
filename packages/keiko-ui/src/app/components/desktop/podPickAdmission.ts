/** The list a connector picker reads its rows from. */
export interface PickableList {
  readonly failed: boolean;
  readonly pods: readonly { readonly id: string; readonly ready: boolean }[];
}

/**
 * The one rule for every connector pick, Chat and Workbench alike (#4698 review): a new pick needs
 * a list read without failure that offers the Pod as ready, because rows a failed refresh kept on
 * screen are not proof. Clearing (`null`) is always allowed.
 */
export function admitsNewPick(list: PickableList, podId: string | null): boolean {
  if (podId === null) return true;
  return !list.failed && list.pods.some((pod) => pod.id === podId && pod.ready);
}
