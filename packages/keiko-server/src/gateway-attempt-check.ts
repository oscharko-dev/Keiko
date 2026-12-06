import type { ModelPort } from "@oscharko-dev/keiko-harness";
import type { GatewayCallRequest, GatewayStreamChunk } from "@oscharko-dev/keiko-model-gateway";

type AttemptAdmission = NonNullable<GatewayCallRequest["attemptAdmission"]>;

// Every physical attempt, including a transport retry, passes the new check and then its existing
// admission. The gateway still owns its reservation and settlement.
export function withAttemptCheck(
  request: GatewayCallRequest,
  check: () => void,
): GatewayCallRequest {
  return {
    ...request,
    attemptAdmission: (input): ReturnType<AttemptAdmission> => {
      check();
      return request.attemptAdmission === undefined
        ? { settle: (): void => undefined }
        : request.attemptAdmission(input);
    },
  };
}

export function guardedModelPort(
  model: ModelPort,
  protect: (request: GatewayCallRequest) => GatewayCallRequest,
): ModelPort {
  const call: ModelPort["call"] = async (request, signal) => {
    const response = await model.call(protect(request), signal);
    return response;
  };
  if (model.callStream === undefined) return { call };
  const stream = model.callStream.bind(model);
  return {
    call,
    callStream: async function* (request, signal): AsyncIterable<GatewayStreamChunk> {
      for await (const chunk of stream(protect(request), signal)) yield chunk;
    },
  };
}
