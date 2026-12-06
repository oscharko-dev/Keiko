import type { ChatGitIndexApprovalPreview } from "@oscharko-dev/keiko-contracts/runtime/chat-tool-authority";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";

export function chatGitIndexApprovalDigest(
  argumentsDigest: string,
  preview: ChatGitIndexApprovalPreview,
): string {
  return sha256Hex(canonicalise({ argumentsDigest, preview }));
}
