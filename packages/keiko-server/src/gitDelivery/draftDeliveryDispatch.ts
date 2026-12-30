import { DraftDeliveryFailure } from "./draftDeliveryTypes.js";

// The provider gateways turn any exception from an adapter into an execution result. Only the
// draft's final local check knows whether it stopped this attempt before calling the adapter.
export async function withDraftDispatchCheck<T>(
  assertCurrent: () => void,
  verify: () => Promise<void>,
  execute: (checks: {
    readonly current: () => boolean;
    readonly beforeSend: () => Promise<void>;
  }) => Promise<T>,
): Promise<T> {
  let refusal: DraftDeliveryFailure | undefined;
  // The gateway's outer guard runs after its snapshot. Return false there to keep the existing
  // no-dispatch evidence. A provider recheck after entry can no longer prove nothing was sent.
  let entered = false;
  const current = (): boolean => {
    try {
      assertCurrent();
      return true;
    } catch (error) {
      if (!(error instanceof DraftDeliveryFailure)) throw error;
      if (!entered) refusal = error;
      return false;
    }
  };

  const beforeSend = async (): Promise<void> => {
    try {
      await verify();
      entered = true;
    } catch (error) {
      if (error instanceof DraftDeliveryFailure) refusal = error;
      throw error;
    }
  };

  const result = await execute({ current, beforeSend });
  if (refusal !== undefined) throw refusal;
  return result;
}
