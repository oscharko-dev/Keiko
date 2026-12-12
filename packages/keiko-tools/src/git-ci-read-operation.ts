import type { GitDeliveryObservationRead } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { isGitHubOwnerAndRepo } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import {
  isGitObjectId,
  isSafeGitRefName,
} from "@oscharko-dev/keiko-contracts/runtime/git-repository";

type CiOperation = Extract<GitDeliveryObservationRead, { kind: "ci" }>;
export type GitCiReadKind = CiOperation["view"];
export interface GitCiReadTarget {
  readonly ownerAndRepo: string;
  readonly prExternalId: string;
  readonly baseBranchName: string;
  readonly headSha: string;
}

export function assertGitCiReadTarget(target: GitCiReadTarget, page: number): void {
  if (!isGitHubOwnerAndRepo(target.ownerAndRepo) || !isGitObjectId(target.headSha))
    throw new TypeError("Invalid CI repository revision");
  if (
    !/^[1-9]\d{0,9}$/u.test(target.prExternalId) ||
    !isSafeGitRefName(target.baseBranchName) ||
    target.baseBranchName.startsWith("refs/")
  )
    throw new TypeError("Invalid CI pull request target");
  if (!Number.isSafeInteger(page) || page < 1 || page > 5)
    throw new TypeError("Invalid CI observation page");
}

export function gitCiReadOperation(
  kind: GitCiReadKind,
  target: GitCiReadTarget,
  page: number,
): GitDeliveryObservationRead {
  return {
    kind: "ci",
    repository: target.ownerAndRepo,
    view: kind,
    pull: target.prExternalId,
    branch: target.baseBranchName,
    head: target.headSha,
    page,
  };
}
