interface ArtifactResolution {
  input: object;
  resolve: (input: object) => object;
}
export function selectArtifacts(root: string): Promise<
  ArtifactResolution & {
    selected: { receipts: readonly { artifact: { name: string } }[] };
  }
>;
export function verifiedRelease(input: object, selected: object, productSha256: string): object;
export function rejectRestagedRoot(release: ArtifactResolution): void;
