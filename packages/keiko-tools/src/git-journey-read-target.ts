import { isGitHubOwnerAndRepo } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";

export interface GitJourneyReadTarget {
  readonly repository: string;
  readonly prNumber: number;
  readonly prNodeId: string;
  readonly issueNumber: number;
  readonly issueIdDigest: string;
}
function number(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 1 && value <= 1_000_000_000;
}
export function assertJourneyTarget(target: GitJourneyReadTarget): void {
  if (
    !isGitHubOwnerAndRepo(target.repository) ||
    !number(target.prNumber) ||
    !number(target.issueNumber)
  )
    throw new TypeError("Invalid journey repository binding");
  if (
    !/^[A-Za-z0-9_=-]{1,256}$/u.test(target.prNodeId) ||
    !/^[a-f0-9]{64}$/u.test(target.issueIdDigest)
  )
    throw new TypeError("Invalid journey provider identity");
}
