// Upgrade lab (#4956): Keiko 1.5.16 up to (not including) 1.6.0. The launcher hands the pairing
// secret over on standard input, and every BFF route needs a paired browser (#4673). Settings ›
// Models still shows 1.5.15's one card for the gateway and its models (the Connection and Models
// regions came with 1.6.0), and Knowledge Pods still live in the older "Local Knowledge" window.
import * as localKnowledge from "./local-knowledge-ui.mjs";
import * as modelCard from "./model-card-ui.mjs";
import { STORE_DAMAGE } from "./store-damage.mjs";
import * as workspace from "./workspace-ui.mjs";

export default Object.freeze({
  id: "v1.5-paired",
  range: Object.freeze({ from: "1.5.16", below: "1.6.0" }),
  secretChannel: "stdin",
  pairingRequired: true,
  missing: Object.freeze({}),
  // Its window functions seed and read; using every item needs a newer version's interface.
  usableAsTarget: false,
  ui: Object.freeze({ ...workspace, ...localKnowledge, ...modelCard }),
  damage: STORE_DAMAGE,
});
