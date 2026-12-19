import type {
  HelpAnswerRequestWire,
  HelpAnswerResponseWire,
} from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import { bffFetchJson } from "@/lib/http";

/** Answers a question about one help guide from that guide alone; nothing of it is stored (#4654). */
export function askHelpQuestion(
  input: HelpAnswerRequestWire,
  signal: AbortSignal,
): Promise<HelpAnswerResponseWire> {
  return bffFetchJson("/api/desktop/help/answer", {
    method: "POST",
    body: JSON.stringify(input),
    signal,
  });
}
