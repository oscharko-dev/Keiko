// Upgrade lab (#4956): Keiko 1.7.0 up to (not including) 2.0.0. Pairing as in 1.5.16; Knowledge
// Pods have their own window, opened from the left rail.
import { STORE_DAMAGE } from "./store-damage.mjs";
import * as ui from "./workspace-ui.mjs";

export default Object.freeze({
  id: "v1.7",
  range: Object.freeze({ from: "1.7.0", below: "2.0.0" }),
  secretChannel: "stdin",
  pairingRequired: true,
  missing: Object.freeze({}),
  usableAsTarget: true,
  ui,
  damage: STORE_DAMAGE,
});
