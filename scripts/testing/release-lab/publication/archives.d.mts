export function selectArtifacts(
  root: string,
  treeProvenJobs: ReadonlySet<string>,
): Promise<{ input: object; selected: { receipts: readonly { artifact: { name: string } }[] } }>;
export function verifiedRelease(input: object, selected: object, productSha256: string): object;
export function rejectRestagedRoot(release: {
  input: object;
  resolve: (input: object) => object;
}): void;
