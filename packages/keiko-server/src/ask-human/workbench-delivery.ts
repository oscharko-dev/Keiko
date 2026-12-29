import { CallerAttemptAdmissionError } from "@oscharko-dev/keiko-security/errors/gateway";
import type { GatewayCallRequest } from "@oscharko-dev/keiko-model-gateway";
import type { WorkbenchReceiptDelivery } from "./workbench-gateway.js";

type AttemptAdmission = NonNullable<GatewayCallRequest["attemptAdmission"]>;
type Reservation = NonNullable<ReturnType<AttemptAdmission>>;

function grantRefused(): CallerAttemptAdmissionError {
  return new CallerAttemptAdmissionError("The Workbench information continuation has ended.");
}

function settleDispatch(
  primary: Reservation | undefined,
  report: (dispatched: boolean) => void,
): Reservation {
  let settled = false;
  const settle: Reservation["settle"] = (usage, dispatched, output) => {
    if (settled) return;
    settled = true;
    try {
      report(dispatched);
    } finally {
      primary?.settle(usage, dispatched, output);
    }
  };
  return { ...primary, settle };
}

/** A local attempt reservation records whether the provider actually received a dispatch. */
export function protectWorkbenchReceipt(
  request: GatewayCallRequest,
  delivery: WorkbenchReceiptDelivery,
): GatewayCallRequest {
  let delivered = false;
  let sending = false;
  const maySend = (): boolean =>
    delivery.current() && (delivered || (!sending && delivery.begin()));
  const admit: AttemptAdmission = (input) => {
    if (!delivery.current()) throw grantRefused();
    const primary = request.attemptAdmission?.(input);
    if (request.attemptAdmission !== undefined && primary === undefined) return undefined;
    if (!maySend()) {
      primary?.settle(undefined, false, "none");
      throw grantRefused();
    }
    if (delivered) return primary ?? { settle: (): void => undefined };
    sending = true;
    return settleDispatch(primary, (dispatched) => {
      try {
        delivery.settle(dispatched);
        delivered = dispatched;
      } finally {
        sending = false;
      }
    });
  };
  return {
    ...request,
    attemptAdmission: admit,
    refreshAttemptMessages: (messages): GatewayCallRequest["messages"] => {
      if (!delivery.current()) throw grantRefused();
      return request.refreshAttemptMessages?.(messages) ?? messages;
    },
  };
}
