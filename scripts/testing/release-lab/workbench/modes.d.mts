export function assertMode(record: object, requested: string, ceiling: string): void;
export function rejectWidening(record: object, ceiling: string): Promise<void>;

export type WorkbenchMemoryHost =
  | { kind: "physical"; idePid: number }
  | { kind: "simulated-macos"; assignmentBytes: number }
  | {
      kind: "verified-vm";
      idePid: number;
      vmAssignmentVerified: boolean;
      vmAssignmentBytes: number;
    };

type Pressure = "normal" | "warning" | "critical";
type Phase = "baseline" | "low-available" | "pressurized" | "recovered";
interface ByteRange {
  min: number;
  max: number;
}

export interface WorkbenchHostWindow {
  count: number;
  pressure: Pressure;
  available: ByteRange;
  free: ByteRange;
  ideResident: ByteRange;
  osAvailable?: ByteRange;
  hostPhysicalBytes?: number;
}

export interface WorkbenchMemoryReading {
  availableBytes: number;
  freeBytes: number;
  ideResidentBytes: number;
  pressure: Pressure;
  osAvailableBytes?: number;
  hostPhysicalBytes?: number;
}

interface RemoteTurn {
  requests: number;
  responses: number;
  tlsVerified: boolean;
  originMatched: boolean;
  modelMatched: boolean;
}

export function assertWorkbenchMemoryHost(
  host: WorkbenchMemoryHost | undefined,
  observed: {
    physicalBytes: number;
    osPhysicalBytes: number;
    virtualized: boolean | undefined;
  },
): void;
export function assertWorkbenchMemorySample(reading: WorkbenchMemoryReading, phase?: Phase): void;
export function assertWorkbenchMemoryWindow(window: WorkbenchHostWindow, phase: Phase): void;
export function workbenchMemoryAdmissionQueued(
  history: readonly { state: string; reason?: string }[],
): boolean;
export function admittedWithoutWorkbenchMemoryWait(proof: {
  state: string;
  memoryQueued?: boolean;
}): boolean;
export function correctWorkbenchMemoryLanes(observations: {
  "low-available": { state: string; memoryQueued?: boolean };
  pressurized: { state: string; recovery?: { state: string; memoryQueued?: boolean } };
}): boolean;
export function memoryViewPreload(
  scope: string,
  simulated?: boolean,
): { preload: string; witness: string; journal: string };
export function prepareSimulatedPressure(options: {
  allocator: { change(action: "grow" | "trim" | "recover"): Promise<{ accepted: boolean }> };
  sampler(): Promise<Pick<WorkbenchMemoryReading, "availableBytes" | "freeBytes" | "pressure">>;
  phase: Phase;
  signal: AbortSignal;
  reference?: WorkbenchHostWindow;
}): Promise<void>;
export function assertExclusivePressureOwner(parent: number, owner: string, kinds: string): void;
interface WorkbenchBffReading {
  sample: number;
  osAvailableBytes: number;
  availableBytes: number;
  pressure?: number;
}
export function installedAdmissionReadings(journal: string): WorkbenchBffReading[];
export function assertInstalledAdmissionsWindow(
  samples: readonly WorkbenchBffReading[],
  host: WorkbenchHostWindow,
  phase: Phase,
  version: string,
): MemoryBffReceipt;
export function parseWorkbenchMacMemory(fields: string): {
  osPhysicalBytes: number;
  pressure: Pressure;
  boot: string;
  model: string;
};
export function parseWorkbenchMacFreePages(fields: string): number;
export function assertComparableWorkbenchPressure(
  reference: WorkbenchHostWindow,
  candidate: WorkbenchHostWindow,
): void;
export function guardMemoryObservation<T>(
  guard: (signal: AbortSignal) => void | Promise<void>,
  work: (signal: AbortSignal) => T | Promise<T>,
): Promise<T>;
export function assertWorkbenchMemoryOutcome(observed: {
  admitted: boolean;
  waitReason?: string;
  terminal: string;
  rendered: boolean;
  remote: RemoteTurn;
}): void;

interface InstalledMemoryArtifact {
  bin: string;
  installDir: string;
  from: "checkout" | "npm" | "tarball";
  productVersion: string;
}

interface WorkbenchMemoryProfile {
  provider: "litellm";
  transport: "observed-tls-relay";
  origin: string;
  modelId: string;
  modelSha256: string;
  configPath: string;
  environment(): Record<string, string>;
  checkpoint(): number;
  observe(request: { after: number; runMarker: string }): RemoteTurn;
  close(): void | Promise<void>;
}

interface MemoryTurnReceipt {
  state: "succeeded";
  memoryQueued: boolean;
  remoteRequests: number;
  remoteResponses: number;
}

interface MemoryBffReceipt {
  reads: number;
  available: ByteRange;
  pressureReads: number;
  pressure?: "normal" | "warning";
}

interface MemoryLaneReceipt {
  version: string;
  runtime: { origin: "portable-release" | "npm-runtime-package"; version: string };
  modelSha256: string;
  observations: Record<
    Exclude<Phase, "recovered">,
    { host: WorkbenchHostWindow; admission: MemoryBffReceipt } & (
      | MemoryTurnReceipt
      | {
          state: "queued-memory-pressure";
          recovery: { host: WorkbenchHostWindow; admission: MemoryBffReceipt } & MemoryTurnReceipt;
        }
    )
  >;
}

export function pressureWorkerControl(
  child: object,
  maximumCount: number,
): {
  alive(): boolean;
  change(action: "grow" | "trim" | "recover"): Promise<{ accepted: boolean; count: number }>;
  stop(): Promise<void>;
};

export function installedWorkbenchMemoryAdmission(options: {
  root: string;
  theme: "light" | "dark";
  artifact: InstalledMemoryArtifact;
  previousArtifact: InstalledMemoryArtifact;
  previousArtifactIntegrity: string;
  artifactIntegrity: string;
  memoryHost?: WorkbenchMemoryHost;
  remoteProfile(options: {
    artifact: InstalledMemoryArtifact;
    stateDir: string;
    theme: "light" | "dark";
  }): Promise<WorkbenchMemoryProfile>;
  awaitHostPhase?(
    phase: Phase,
    options: { trial: string; productVersion: string; signal: AbortSignal },
  ): void | Promise<void>;
}): Promise<{
  status: "passed";
  negativeControl: "passed";
  memoryAdmission: {
    platform: "darwin";
    arch: string;
    theme: "light" | "dark";
    hostKind: WorkbenchMemoryHost["kind"];
    physicalBytes: number;
    hostPhysicalBytes: number;
    simulatedWorkload?: { intellij: number; browser: number; teams: number };
    provider: "remote-litellm-observed-tls";
    reference: MemoryLaneReceipt;
    candidate: MemoryLaneReceipt;
  };
}>;
