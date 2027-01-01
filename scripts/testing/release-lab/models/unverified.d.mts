export function continueSetup(page: {
  waitForEvent(event: "load"): Promise<unknown>;
  getByRole(
    role: "dialog",
    options: { name: string; exact: true },
  ): {
    getByRole(
      role: "button",
      options: { name: string; exact: true },
    ): {
      click(): Promise<void>;
    };
  };
}): Promise<void>;
interface NamedProbeObservation {
  readonly kind: string;
  readonly model?: string;
  readonly probe?: string;
  readonly path?: string;
}

interface DiscoveryCompletionObservation {
  readonly configPresent: boolean;
  readonly closedWithoutReply: boolean;
  readonly durationMs: number;
}

export function assertNamedSetupProbes(calls: readonly NamedProbeObservation[]): void;
export function assertPassive(rows: readonly object[], streamCorrelation: string): void;
export function assertPassiveWorkbenchProfile(
  profile: { readonly status: string; readonly reason?: string },
  reason: "conversation-not-ready" | "no-tool-calling",
): void;
export function assertRefusal(response: object): Promise<void>;
export function assertSetupCompletionTimeout(
  observation: DiscoveryCompletionObservation,
  rows: readonly object[],
  id: string,
): void;
export function rejectAdmission(response: object): Promise<void>;
export function rejectNamedSetupProbes(calls: readonly NamedProbeObservation[]): Promise<void>;
export function rejectSetupCompletionTimeout(
  observation: DiscoveryCompletionObservation,
  rows: readonly object[],
  id: string,
): Promise<void>;
export function verifiedSetup(
  result: {
    status: number;
    id: string;
    body: {
      ok: boolean;
      testedModelIds: readonly string[];
      unverifiedChatModelIds?: readonly string[] | null;
    };
  },
  tested: readonly string[],
  unverified: readonly string[],
): void;
