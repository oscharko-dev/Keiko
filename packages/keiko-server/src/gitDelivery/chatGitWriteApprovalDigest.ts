import type { ChatGitWriteApprovalPreview } from "@oscharko-dev/keiko-contracts/runtime/chat-tool-authority";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";

export function chatGitWriteApprovalDigest(
  argumentsDigest: string,
  preview: ChatGitWriteApprovalPreview,
): string {
  return sha256Hex(canonicalise({ argumentsDigest, preview }));
}
