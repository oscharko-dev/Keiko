// Upgrade lab (#4956): Keiko 1.6.0 up to (not including) 1.7.0. Pairing as in 1.5.16; Settings ›
// Models now has its Connection and Models regions. Knowledge Pods still live in the older "Local
// Knowledge" window.
import * as localKnowledge from "./local-knowledge-ui.mjs";
import { STORE_DAMAGE } from "./store-damage.mjs";
import * as workspace from "./workspace-ui.mjs";

export default Object.freeze({
  id: "v1.6",
  range: Object.freeze({ from: "1.6.0", below: "1.7.0" }),
  secretChannel: "stdin",
  pairingRequired: true,
  // Every item this bench seeds exists in this range; a later range lists the ones it lacks here,
  // with the reason, as `{ check: "reason" }`.
  missing: Object.freeze({}),
  // Its window functions seed and read; using every item needs a newer version's interface.
  usableAsTarget: false,
  ui: Object.freeze({ ...workspace, ...localKnowledge }),
  damage: STORE_DAMAGE,
});
