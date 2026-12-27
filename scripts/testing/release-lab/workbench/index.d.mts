export function run(options: { id: string; root: string }): Promise<{
  status: "passed";
  negativeControl: "passed";
}>;
export function approval(id: string, lines: readonly object[], base: string, head: string): object;
export function branch(refs: Record<string, string>): void;
export function publishedTestArguments(report: string): readonly string[];
export function rendersAnswer(visible: string, source: string, only?: boolean): boolean;
export function requirePublishedTests(repaired: string, unrepaired: string): void;
export function requireIsolatedResult(result: {
  attestation?: { networkEnforced: boolean; filesystemEnforced: boolean };
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  truncated: boolean;
  outputRedacted: boolean;
  stdout: string;
}): string;
export function explanation(id: string, answer: string): void;
export function nativeRefusal(id: string, lines: readonly object[], repo?: string): object;
export function outcome(log: string, scenario: string): object;
export function receipts(runId: string, lines: readonly object[]): object[];
export function wake(target: object, lines: readonly object[]): object;
export function windows(report: object): void;
export function scheduleAnswer(messages: readonly object[], visible: string): void;

interface BrowserFailure {
  readonly error: string;
  readonly elapsedMs: number;
}

export function assertWorkbenchTimeout(
  failure: BrowserFailure,
  rows: readonly object[],
  target: { readonly correlation: string; readonly call: string; readonly deadlineMs: number },
): void;

export function assertWorkbenchPreemption(
  proof: {
    readonly failure?: BrowserFailure;
    readonly correlation: string;
    readonly stopped: object;
    readonly runId: string;
    readonly order: readonly string[];
  },
  rows: readonly object[],
): void;

export function assertWorkbenchModelRefusal(
  proof: {
    readonly status: number;
    readonly code?: string;
    readonly runId?: string;
    readonly correlation: string;
    readonly responseCorrelation?: string;
    readonly errorCorrelation?: string;
    readonly before: object;
    readonly after: object;
    readonly providerRequests: number;
    readonly turnAttempts: number;
    readonly lookup?: {
      readonly attemptId: string;
      readonly status: number;
      readonly code?: string;
      readonly runId?: string;
    };
  },
  rows: readonly object[],
): void;

interface WorkbenchStartRequest {
  method(): string;
}

interface WorkbenchStartRoute {
  request(): WorkbenchStartRequest;
  abort(): Promise<void>;
  continue(): Promise<void>;
  fallback(): Promise<void>;
}

export type WorkbenchStartRouteHandler = (route: WorkbenchStartRoute) => Promise<void>;

export function holdOriginalWorkbenchStart(options: {
  readonly page: {
    route(matches: (url: URL) => boolean, handler: WorkbenchStartRouteHandler): Promise<void>;
    unroute(matches: (url: URL) => boolean, handler: WorkbenchStartRouteHandler): Promise<void>;
  };
  readonly baseURL: string;
}): Promise<{
  readonly state: {
    readonly request: WorkbenchStartRequest | undefined;
    readonly requests: number;
  };
  forward(): void;
  close(): Promise<void>;
}>;

export function assertWorkbenchStartWait(
  proof: {
    readonly connectedMs: number;
    readonly failure: BrowserFailure;
    readonly admissionId: string;
    readonly correlation: string;
  },
  rows: readonly object[],
): void;

export function assertWorkbenchMcpWait(
  proof: {
    readonly runId: string;
    readonly beforeRelease: number;
    readonly betweenReleases: number;
    readonly turn: {
      readonly attempts: number;
      readonly arrivedAt?: number;
      readonly readyServers?: readonly string[];
    };
    readonly servers: readonly { readonly name: string; readonly releasedAt?: number }[];
    readonly cancelled: boolean;
    readonly cancelledBeforeRelease: boolean;
    readonly startupValidations: readonly string[];
  },
  rows: readonly object[],
): void;
