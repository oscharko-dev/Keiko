import type {
  GitHubMutationConfirmation,
  GitHubReviewConfirmation,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";

export function gitHubNativeReviewDigest(review: GitHubReviewConfirmation): string {
  return sha256Hex(canonicalise(review));
}

/** Bind the reviewed provider effect and the exact call retained by the active Chat turn. */
export function gitHubReviewApprovalDigest(
  operation: string,
  argumentsDigest: string,
  githubReview: GitHubReviewConfirmation,
): string {
  return sha256Hex(canonicalise({ operation, argumentsDigest, githubReview }));
}

export function gitHubMutationApprovalDigest(
  argumentsDigest: string,
  githubMutation: GitHubMutationConfirmation,
): string {
  return sha256Hex(
    canonicalise({ operation: githubMutation.operation, argumentsDigest, githubMutation }),
  );
}
