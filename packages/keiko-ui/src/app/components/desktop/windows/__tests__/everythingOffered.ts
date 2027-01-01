import type * as InterfaceOffer from "../interfaceOffer";

type Offer = typeof InterfaceOffer;

/**
 * The interface offer with every surface open, for tests of surfaces the release hides (#4846).
 * It keeps the module's other exports, so a new one never turns into a missing mock.
 */
export async function everythingOffered(
  original: () => Promise<unknown>,
  overrides: Partial<Offer> = {},
): Promise<Offer> {
  return {
    ...((await original()) as Offer),
    INTERFACE_HIDDEN_WINDOW_TYPES: new Set(),
    isWindowTypeOffered: () => true,
    isFigmaSetupOffered: () => true,
    // The module's own export reads the real list, not the override above.
    isMemoryInterfaceOffered: () => true,
    ...overrides,
  };
}
