interface InstallationBinding {
  artifact: { installDir: string };
  subject: { sha256: string };
}
interface DiagnosticDirectoryCustody {
  parent: string;
  identity: { dev: bigint; ino: bigint };
}
export function installationDigest(installDir: string): string;
export function packagePayloadDigest(packageRoot: string): string;
export function scratch<T>(operation: (root: string) => T | Promise<T>): Promise<T>;
export function copyVerifiedCapture(
  input: { file: string; size?: number } & ({ sha256: string } | { sha512: string }),
  destination: string,
  options: { maximum: number; code: string; executable?: boolean },
): { file: string; size: number };
export function requireUnchangedInstallations(
  ...bindings: (InstallationBinding | undefined)[]
): void;
export function holdDiagnosticSecret(value: string): void;
export function privateFailureCapture(known?: readonly (string | undefined)[]): {
  run<T>(operation: () => T): T;
  record: (location: { id?: string; theme?: string; command?: string }, error: unknown) => void;
  write(path: string, custody?: DiagnosticDirectoryCustody): "absent" | "written" | "withheld";
};
export function writeFailureDiagnostics(
  capture: ReturnType<typeof privateFailureCapture>,
  path: string,
): "absent" | "written" | "withheld";
export function requireFreshReceipt(path: string): void;
