import {
  CallerAttemptAdmissionError,
  ContextOverflowError,
} from "@oscharko-dev/keiko-model-gateway";
import { describe, expect, it } from "vitest";
import { CallerDeadlineError, TimeoutError } from "@oscharko-dev/keiko-security/errors/gateway";
import { gatewayErrorStatus, isGatewayAdmissionRefusal } from "./grounded-gateway-error-status.js";

describe("the status of a call that ran out of time", () => {
  it("is the same whoever set the limit", () => {
    expect(gatewayErrorStatus(new TimeoutError("limit"))).toBe(503);
    expect(gatewayErrorStatus(new CallerDeadlineError("limit"))).toBe(503);
    expect(gatewayErrorStatus(new ContextOverflowError("too long"))).toBe(502);
  });
});

describe("an optional call's refusal", () => {
  it("is only the caller's own admission refusal", () => {
    expect(isGatewayAdmissionRefusal(new CallerAttemptAdmissionError("refused"))).toBe(true);
    expect(isGatewayAdmissionRefusal(new ContextOverflowError("too long"))).toBe(false);
    expect(isGatewayAdmissionRefusal(new Error("GATEWAY_ATTEMPT_ADMISSION_DENIED"))).toBe(false);
  });
});
