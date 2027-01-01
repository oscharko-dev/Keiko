// Dev commands also load this leaf directly before the workspace is built.
// An empty path would resolve to the launch folder. Preserve nonempty names, including spaces.
export function configuredDirectory(value: string | undefined): string | undefined {
  return value === "" ? undefined : value;
}
