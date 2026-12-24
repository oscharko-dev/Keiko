interface Entry {
  digest: string;
  executable: boolean;
  executeBits?: number;
}
export function assertLauncherMode(executeBits: number | undefined): void;
export function assertNativeMacArchitecture(arch: string, machine: string, brand: string): void;
export function assertFolderEntries(entries: readonly string[]): void;
export function assertUnprovisionedFolder(
  entries: Iterable<string>,
  manifest: { provisionedConfig: unknown },
): void;
export function assertContents(
  expected: Map<string, Entry>,
  actual: Map<string, Entry>,
  mode: boolean,
): void;
export function requiredNode(source: Map<string, Entry>): Map<string, Entry>;
export function assertDownloads(packages: Record<string, object>): [string, object][];
export function registryPath(value: string): string;
export function lockedTarballs(packages: Record<string, object>): Map<string, string>;
export function assertLaunchIdentity(
  health: object | undefined,
  version: string,
  pid: object | undefined,
  binary: boolean,
): void;
export function assertNewLaunch(previous: object, current: object): void;
export function assertExternallyManaged(report: object): void;
export function assertInstalledRecord(shipped: string, declared: string, installed?: string): void;
export function assertRuntimeVersion(required: string, locked: string, installed: string): void;
export function assertRuntimeBytes(expected: string, actual: string): void;
