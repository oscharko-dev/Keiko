export function markerScanner(markers: readonly string[]): {
  found: boolean[];
  accept(bytes: Buffer): void;
};
export function takeModelCredentials(
  environment: Record<string, string | undefined>,
): Record<string, string | undefined>;
export function privateModelProfile(
  path: string,
  root: string,
  supplied?: Readonly<Record<string, string | undefined>>,
): { configPath: string; credentials: Record<string, string> };
export function prepareModelWarmup(
  path: string,
  credentialEnv?: Readonly<Record<string, string | undefined>>,
): Promise<{
  beforeActivation(modelId: string): Promise<void>;
  requireComplete(modelIds: readonly string[]): void;
}>;
type TransportFault =
  "rate-limit" | "unavailable" | "rejected" | "reset-before-headers" | "reset-after-content";
interface ObservedAttempt {
  kind: TransportFault | "forward";
  receivedAt: number;
  sentAt?: number;
  terminalHeld: boolean;
  cutApplied: boolean;
  cut(): void;
}
export function observedModel(
  configPath: string,
  root: string,
  credentialEnv?: Readonly<Record<string, string | undefined>>,
): Promise<{
  configPath: string;
  childEnvironment(): Record<string, string>;
  arm(markers: readonly string[]): { stream: boolean; found: boolean[] }[];
  faultNextChat(
    queue: readonly TransportFault[],
    witness: string,
  ): {
    attempts: ObservedAttempt[];
    finish(): void;
  };
  stop(): Promise<void>;
}>;
