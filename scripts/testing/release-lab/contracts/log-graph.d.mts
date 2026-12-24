export function logGraph(
  mutation?: "owner-imports-domain" | "domain-imports-owner",
): Promise<readonly string[]>;
export function logDependencies(name: string): readonly string[];
interface RegistryIdentity {
  readonly release: string;
  readonly catalogDigest: string;
  readonly sourceCommit: string;
}
export function versionedRegistryHistory(omitGeneration?: boolean): Promise<{
  readonly version: string;
  readonly expected: readonly RegistryIdentity[];
  readonly actual: readonly RegistryIdentity[];
}>;
