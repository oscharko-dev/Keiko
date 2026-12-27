import { CORRELATION_HEADER, newClientCorrelationId } from "./bff-correlation";
import { reportClientDiagnostic } from "./client-diagnostics";
import { clientErrorEvidence } from "./client-error-evidence";
import { sessionRead } from "./inflight-reads";

/** Where the server serves the picture of one sent question while it still holds it. */
export function chatPictureAddress(messageId: string, imageId: string): string {
  const query = new URLSearchParams({ message: messageId, image: imageId });
  return `/api/desktop/chat/images?${query.toString()}`;
}

/**
 * Whether the server still holds a picture the page could not show. An answer that it does not is
 * not a failure; that it does means the browser could not draw it. That and a failed question are
 * reported, body-free, under the question's own correlation.
 */
export async function chatPictureHeld(address: string): Promise<boolean> {
  const correlationId = newClientCorrelationId();
  try {
    const { ok, status, body } = await sessionRead(address, {
      cache: "no-store",
      headers: { [CORRELATION_HEADER]: correlationId },
    });
    await body?.cancel();
    if (status === 404) return false;
    if (!ok) throw new Error(`HTTP ${status.toString()}`);
  } catch (error) {
    reportClientDiagnostic("Keiko could not read a picture sent with a question.", {
      correlationId,
      errorKind: "unavailable",
      errorEvidence: clientErrorEvidence(error),
    });
    throw error;
  }
  reportClientDiagnostic("Keiko could not show a picture that the server still holds.", {
    correlationId,
    errorKind: "unavailable",
  });
  return true;
}
