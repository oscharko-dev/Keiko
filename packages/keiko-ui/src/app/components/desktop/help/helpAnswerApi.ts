import type {
  HelpAnswerRequestWire,
  HelpAnswerResponseWire,
} from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import { CORRELATION_HEADER } from "@/lib/bff-correlation";
import { bffFetchJson } from "@/lib/http";

/**
 * Answers a question about one help guide from that guide alone; nothing of it is stored (#4654). A
 * spoken question brings the correlation of its turn.
 */
export function askHelpQuestion(
  input: HelpAnswerRequestWire,
  signal: AbortSignal,
  correlationId?: string,
): Promise<HelpAnswerResponseWire> {
  return bffFetchJson("/api/desktop/help/answer", {
    method: "POST",
    body: JSON.stringify(input),
    signal,
    ...(correlationId === undefined ? {} : { headers: { [CORRELATION_HEADER]: correlationId } }),
  });
}
