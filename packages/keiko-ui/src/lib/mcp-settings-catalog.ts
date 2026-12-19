import { bffFetchJson } from "./http";

const initialMutationState = { pending: 0 };
let mutationState = initialMutationState;
const listeners = new Set<() => void>();

export function subscribeToMcpSettingsChanges(listener: () => void): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

export function mcpSettingsMutationState(): Readonly<typeof initialMutationState> {
  return mutationState;
}

export function initialMcpSettingsMutationState(): Readonly<typeof initialMutationState> {
  return initialMutationState;
}

function changePending(by: number): void {
  mutationState = { pending: mutationState.pending + by };
  for (const listener of listeners) listener();
}

/** Every choice read must start after the last in-flight Settings write has settled. */
export async function withMcpSettingsChange<T>(change: () => Promise<T>): Promise<T> {
  changePending(1);
  try {
    return await change();
  } finally {
    changePending(-1);
  }
}

export function writeMcpSettings<T>(path: string, init: RequestInit): Promise<T> {
  return withMcpSettingsChange(() => bffFetchJson<T>(path, init));
}
