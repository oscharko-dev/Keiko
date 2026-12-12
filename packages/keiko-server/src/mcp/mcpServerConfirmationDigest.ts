import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security";

/**
 * The approval digest of a card that shows an external server's question. Like a GitHub review's,
 * it binds what the person reads: two questions about the same call give two digests.
 */
export function mcpServerConfirmationApprovalDigest(
  operation: string,
  argumentsDigest: string,
  message: string,
): string {
  return sha256Hex(
    canonicalise({ operation, argumentsDigest, serverConfirmation: sha256Hex(message) }),
  );
}
